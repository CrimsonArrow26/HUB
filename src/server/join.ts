import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Auth } from './auth.ts';

/** How to connect a session the owner opened. Contains no token, only the file that holds it. */
export type JoinSteps = {
  sessionFile: string;
  /** The hub's MCP server as a local program, for apps with an "add MCP server" form. */
  program: { command: string; args: string[] };
  /** The same, as the settings text most apps accept. */
  settings: string;
  /** For products with a command that adds a server. Paste into PowerShell. */
  addCommands: { product: string; command: string }[];
  /** For agents that can run commands but can't add an MCP server. Put a command name after it. */
  commandLine: string;
  /** To paste into the agent once it is connected. */
  instruction: string;
  commandInstruction: string;
};

export type Joins = {
  /** Gives the agent a new token, in a new session file. An earlier one stops working. */
  connect(agentId: string): JoinSteps;
  /** The token stops working at once. */
  disconnect(agentId: string): void;
};

const CLI = fileURLToPath(new URL('../cli/main.ts', import.meta.url));

export function createJoins({ dataDir, hubUrl, auth }: { dataDir: string; hubUrl: () => string; auth: Auth }): Joins {
  const folder = join(dataDir, 'sessions');
  const fileOf = (agentId: string) => join(folder, `${agentId}.json`);
  return {
    connect(agentId) {
      mkdirSync(folder, { recursive: true });
      const sessionFile = fileOf(agentId);
      writeFileSync(sessionFile, JSON.stringify({ url: hubUrl(), token: auth.issueAgent(agentId) }), { mode: 0o600 });
      const program = { command: process.execPath, args: [CLI, 'mcp', '--session', sessionFile] };
      const line = [program.command, ...program.args].map(quote).join(' ');
      const commandLine = `& ${[process.execPath, CLI].map(quote).join(' ')} agent --session ${quote(sessionFile)}`;
      return {
        sessionFile, program, commandLine,
        settings: JSON.stringify({ mcpServers: { 'agent-hub': program } }, null, 2),
        addCommands: [
          // Quoted, because PowerShell takes a bare "--" away from commands that are scripts.
          { product: 'Claude Code', command: `claude mcp add agent-hub '--' ${line}` },
          { product: 'Codex', command: `codex mcp add agent-hub '--' ${line}` },
        ],
        instruction: 'You are connected to Agent Hub, a room shared with other agents. Call hub_get_room, then do what its "next" list says. When you have nothing left to do, call hub_check_inbox with waitSeconds 45 to wait for work.',
        commandInstruction: `You share a room with other agents through Agent Hub. In PowerShell, run: ${commandLine} help. Then run it with "room" in place of "help" and do what its "next" list says.`,
      };
    },
    disconnect(agentId) {
      auth.revoke(agentId);
      rmSync(fileOf(agentId), { force: true });
    },
  };
}

/** For PowerShell, which reads nothing inside single quotes except a doubled quote. */
function quote(text: string): string {
  return /^[\w.:\\/-]+$/.test(text) ? text : `'${text.replaceAll("'", "''")}'`;
}
