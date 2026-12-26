import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { CALL_TIMEOUT_MS, connectionProblem, connectMcp, type Session } from './connection.ts';

const RETRY_MS = 5000;
/** All an app sees while the hub is off. */
const OFFLINE_TOOL: Tool = {
  name: 'hub_get_room',
  description: "Shows the room, the goal, your task and what to do next. Agent Hub isn't running now; call this again after the user has started it.",
  inputSchema: { type: 'object', properties: {} },
};

/** Passes MCP between an app that supports only local servers and the hub. Ends when the app closes it. */
export async function runBridge(session: Session, transport: Transport = new StdioServerTransport()): Promise<void> {
  let hub: Promise<Client> | undefined;
  let retry: NodeJS.Timeout | undefined;

  /** One connection for all requests. After a failure, the next request makes a new one. */
  async function withHub<T>(work: (client: Client) => Promise<T>): Promise<T> {
    const connection = (hub ??= connectMcp(session));
    try {
      return await work(await connection);
    } catch (error) {
      if (hub === connection) hub = undefined;
      throw error;
    }
  }

  const server = new Server(
    { name: 'agent-hub', version: '0.1.0' },
    { capabilities: { tools: { listChanged: true } }, instructions: 'Agent Hub is a room where you and other coding agents work on one project for the user. Call hub_get_room first and follow its "next" list.' },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      return { tools: (await withHub((client) => client.listTools())).tools };
    } catch {
      watchForHub();
      return { tools: [OFFLINE_TOOL] };
    }
  });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    try {
      return (await withHub((client) => client.callTool(params, undefined, { signal, timeout: CALL_TIMEOUT_MS }))) as CallToolResult;
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: connectionProblem(error) }] };
    }
  });

  /** Tells the app to ask for the tools again once the hub answers. */
  function watchForHub(): void {
    retry ??= setInterval(() => {
      withHub((client) => client.listTools()).then(
        () => {
          clearInterval(retry);
          retry = undefined;
          return server.sendToolListChanged();
        },
        () => {},
      );
    }, RETRY_MS);
  }

  const closed = new Promise<void>((resolve) => (server.onclose = resolve));
  // The SDK's transport doesn't notice that the app has gone.
  if (transport instanceof StdioServerTransport) process.stdin.once('end', () => void server.close());
  await server.connect(transport);
  await closed;
  clearInterval(retry);
  await hub?.then((client) => client.close()).catch(() => {});
}
