import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

/** Where the hub is and which agent this is. */
export type Session = { url: string; token: string };

/** From `--session <file>`, or HUB_URL and HUB_TOKEN, which the hub sets for agents it starts. */
export function readSession(file: string | undefined, env: NodeJS.ProcessEnv = process.env): Session {
  if (file === undefined) {
    if (env.HUB_URL && env.HUB_TOKEN) return checkSession({ url: env.HUB_URL, token: env.HUB_TOKEN });
    throw new Error('Say which session this is with --session <file>. The hub shows the file when you connect an agent.');
  }
  let content: unknown;
  try {
    content = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`The session file "${file}" can't be read. The session may have been disconnected. Connect the agent again.`);
  }
  return checkSession(content as Partial<Session>);
}

function checkSession({ url, token }: Partial<Session>): Session {
  // The token must never go to another computer.
  if (typeof url !== 'string' || !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(url)) throw new Error('The session does not name a hub on this PC.');
  if (typeof token !== 'string' || token === '') throw new Error('The session has no token.');
  return { url, token };
}

/** Longer than the longest wait of any hub tool. */
export const CALL_TIMEOUT_MS = 120_000;

export async function connectMcp({ url, token }: Session): Promise<Client> {
  const client = new Client({ name: 'agent-hub-cli', version: '0.1.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}

/** What to tell an agent when a request to the hub failed. */
export function connectionProblem(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  if (/\b401\b|valid token|unauthorized/i.test(text)) return 'This session is no longer connected to Agent Hub. Ask the user to connect it again.';
  if (/fetch failed|ECONNREFUSED|ECONNRESET|socket|terminated/i.test(text)) return "Agent Hub isn't running. Ask the user to start it, then try again.";
  return `Agent Hub could not be reached: ${text}`;
}
