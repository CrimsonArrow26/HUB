import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createAuth } from './auth.ts';
import { loadConfig, type Config } from './config.ts';
import { openDb } from './db.ts';
import { createEvents } from './events.ts';
import { buildServer, reservePort, startServer } from './http.ts';
import { createNotes } from './notes.ts';
import { createTasks } from './tasks.ts';
import { createUsage } from './usage.ts';

const CLEAN_UP_EVERY_MS = 30_000;

export type Hub = {
  url: string;
  close(): Promise<void>;
};

export async function startHub({ port, dataDir }: Config): Promise<Hub> {
  // First, so a second hub finds out about the running one before it opens that hub's data.
  const reserved = await reservePort(port).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EADDRINUSE') throw error;
    throw new Error(`Port ${port} is already in use, probably by another Agent Hub. Use that one, or set AGENT_HUB_PORT to a different port.`);
  });
  try {
    const db = openDb(join(dataDir, 'hub.db'));
    try {
      const now = Date.now;
      const ctx = { db, events: createEvents(db, now), now, newId: randomUUID, auth: createAuth(db, dataDir) };
      const app = buildServer(ctx);
      const tasks = createTasks(ctx);
      const notes = createNotes(ctx);
      const usage = createUsage(ctx);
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
      const url = await startServer(app, reserved);
      const timer = setInterval(() => {
        attempt('Freeing and assigning tasks', tasks.expire);
        attempt('Forgetting old usage figures', usage.expire);
        writeNotes();
      }, CLEAN_UP_EVERY_MS);
      return {
        url,
        async close() {
          clearInterval(timer);
          await app.close();
          db.close();
        },
      };
    } catch (error) {
      db.close();
      throw error;
    }
  } catch (error) {
    reserved.close();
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
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
