import { spawn } from 'node:child_process';
import { mkdirSync, openSync, closeSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createApi, type Api, ApiError } from '../client/api.ts';
import { buildId } from '../server/build.ts';
import type { Config } from '../server/config.ts';

const SERVER = fileURLToPath(new URL('../server/main.ts', import.meta.url));
const START_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 30_000;

/** The running hub, or null. */
export async function findHub({ port, dataDir }: Config): Promise<Api | null> {
  let token: string;
  try {
    token = readFileSync(join(dataDir, 'ui-token'), 'utf8').trim();
  } catch {
    return null;
  }
  const api = createApi({ url: `http://127.0.0.1:${port}`, token });
  try {
    await api.status();
    return api;
  } catch (error) {
    if (error instanceof ApiError && error.code === 'offline') return null;
    throw new Error(`Port ${port} is used by another program, or by a hub with other data. Set AGENT_HUB_PORT to a different port.`);
  }
}

/** Waits for a hub that is stopping. False if it takes too long. */
export async function waitUntilGone(config: Config): Promise<boolean> {
  for (const end = Date.now() + STOP_TIMEOUT_MS; Date.now() < end; await sleep(100)) {
    if (!(await findHub(config))) return true;
  }
  return false;
}

/**
 * Starts the hub in the background if it isn't running. It goes on after this program ends. One that runs earlier
 * code is replaced, unless that would interrupt something. `notice` tells the owner about either.
 */
export async function ensureHub(config: Config): Promise<{ api: Api; started: boolean; notice?: string }> {
  const running = await findHub(config);
  let notice: string | undefined;
  if (running) {
    const status = await running.status().catch(() => null);
    // Joining one that is stopping would leave the window without a hub in a moment.
    if (status && !status.stopping) {
      if (status.build === buildId()) return { api: running, started: false };
      const busy = status.rooms.flatMap(({ working, running: commands }) => [...working, ...commands]);
      if (busy.length > 0) {
        return { api: running, started: false, notice: `The hub still runs an earlier version, so some things may not work. It restarts by itself the next time you open it, once these have finished: ${busy.join(', ')}.` };
      }
      await running.stopHub();
      notice = 'Agent Hub was updated, so the hub was restarted.';
    }
    if (!(await waitUntilGone(config))) throw new Error('The hub is still stopping. Try again in a moment.');
  }
  mkdirSync(config.dataDir, { recursive: true });
  const logFile = join(config.dataDir, 'hub.log');
  const log = openSync(logFile, 'a');
  const env = { ...process.env, AGENT_HUB_PORT: String(config.port), AGENT_HUB_DATA: config.dataDir };
  const child = spawn(process.execPath, [SERVER], { detached: true, windowsHide: true, stdio: ['ignore', log, log], env, cwd: config.dataDir });
  closeSync(log);
  let exited = false;
  child.on('error', () => (exited = true)).on('exit', () => (exited = true));
  child.unref();
  // If two terminals start one at the same time, the second finds the port taken and ends. Both find the first.
  for (const end = Date.now() + START_TIMEOUT_MS; Date.now() < end; await sleep(100)) {
    const api = await findHub(config).catch((error: unknown) => {
      if (exited) throw error;
      return null;
    });
    if (api) return { api, started: !exited && !notice, notice };
  }
  throw new Error(`The hub did not start. Its log is ${logFile}.`);
}
