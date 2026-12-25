import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export type Config = {
  port: number;
  dataDir: string;
  /** Overrides the search for the Codex desktop app's bundled `codex.exe`. */
  codexPath?: string;
};

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env): Config {
  const localAppData = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const config: Config = {
    port: env.AGENT_HUB_PORT ? parsePort(env.AGENT_HUB_PORT) : 4777,
    dataDir: resolve(env.AGENT_HUB_DATA || join(localAppData, 'agent-hub')),
  };
  if (env.AGENT_HUB_CODEX) config.codexPath = resolve(env.AGENT_HUB_CODEX);
  return config;
}

function parsePort(text: string): number {
  const port = Number(text);
  if (!/^\d+$/.test(text) || port < 1 || port > 65535) {
    throw new Error(`AGENT_HUB_PORT must be a number from 1 to 65535, but is "${text}".`);
  }
  return port;
}
