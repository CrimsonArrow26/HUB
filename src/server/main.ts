import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createAuth } from './auth.ts';
import { loadConfig, type Config } from './config.ts';
import { openDb } from './db.ts';
import { createEvents } from './events.ts';
import { buildServer, reservePort, startServer } from './http.ts';
import { createNotes } from './notes.ts';
import { lockData, trackProcesses } from './recover.ts';
import { createRooms } from './rooms.ts';
import { createTasks } from './tasks.ts';
import { createServices, type ServiceOptions } from './services.ts';

const CLEAN_UP_EVERY_MS = 30_000;
const ASK_USAGE_EVERY_MS = 5 * 60_000;

export type Hub = {
  url: string;
  /** Settles when an interface asks the hub to stop. The caller then closes it. */
  stopRequested: Promise<void>;
  close(): Promise<void>;
};

/** `replace` puts other parts in, for tests. */
export async function startHub({ port, dataDir, codexPath }: Config, replace: Partial<Pick<ServiceOptions, 'adapters' | 'env'>> = {}): Promise<Hub> {
  // First, so a second hub finds out about the running one before it opens that hub's data.
  const reserved = await reservePort(port).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EADDRINUSE') throw error;
    throw new Error(`Port ${port} is already in use, probably by another Agent Hub. Use that one, or set AGENT_HUB_PORT to a different port.`);
  });
  let unlock = () => {};
  try {
    unlock = lockData(dataDir);
    const db = openDb(join(dataDir, 'hub.db'));
    let untrack = () => {};
    try {
      untrack = await trackProcesses(db);
      const now = Date.now;
      const ctx = { db, events: createEvents(db, now), now, newId: randomUUID, auth: createAuth(db, dataDir) };
      let url = '';
      const services = createServices(ctx, { dataDir, env: process.env, codexPath, hubUrl: () => url, ...replace });
      const { folder, approvals, scheduler, usage } = services;
      let requestStop = () => {};
      const stopRequested = new Promise<void>((resolve) => (requestStop = resolve));
      const app = buildServer(ctx, services, requestStop);
      const rooms = createRooms(ctx);
      const tasks = createTasks(ctx);
      const notes = createNotes(ctx);
      const attempt = (what: string, run: () => void) => {
        try {
          run();
        } catch (error) {
          console.error(`${what} failed:`, error);
        }
      };
      const writeNotes = () => attempt('Writing shared notes', notes.writePending);
      // Before any agent connects: finishes notes that a crash interrupted.
      writeNotes();
      // Nobody could claim a task while the hub was off.
      tasks.restartWaits();
      await folder.recover();
      url = await startServer(app, reserved);
      scheduler.start();
      const timer = setInterval(() => {
        // First what keeps agents their tasks, then what takes tasks away, then what follows from that.
        attempt('Keeping turns with waiting commands', approvals.keepTurns);
        attempt('Looking after agents', scheduler.tick);
        attempt('Noticing silent sessions', () => db.tx(() => rooms.markAway().forEach((roomId) => tasks.route(roomId))));
        attempt('Freeing and assigning tasks', tasks.expire);
        folder.expire().catch((error: unknown) => console.error('Ending expired turns failed:', error));
        attempt('Forgetting old usage figures', usage.expire);
        writeNotes();
      }, CLEAN_UP_EVERY_MS);
      // Each product reports its own trouble, so this never fails.
      void usage.poll();
      const usageTimer = setInterval(() => void usage.poll(), ASK_USAGE_EVERY_MS);
      return {
        url,
        stopRequested,
        async close() {
          clearInterval(timer);
          clearInterval(usageTimer);
          await services.close();
          await app.close();
          untrack();
          db.close();
          unlock();
        },
      };
    } catch (error) {
      untrack();
      db.close();
      throw error;
    }
  } catch (error) {
    reserved.close();
    unlock();
    throw error;
  }
}

if (import.meta.main) {
  try {
    const hub = await startHub(loadConfig(process.env));
    console.log(`Agent Hub is running at ${hub.url}. Press Ctrl+C to stop it.`);
    const stop = () => {
      // A second Ctrl+C ends the program at once.
      process.off('SIGINT', stop).off('SIGTERM', stop);
      hub.close().then(
        () => console.log('Agent Hub has stopped.'),
        (error: unknown) => {
          console.error('Agent Hub did not stop cleanly:', error);
          process.exitCode = 1;
        },
      );
    };
    process.on('SIGINT', stop).on('SIGTERM', stop);
    void hub.stopRequested.then(stop);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
