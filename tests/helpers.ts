import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import { openDb, type Db } from '../src/server/db.ts';
import { createEvents } from '../src/server/events.ts';
import type { Ctx } from '../src/server/rooms.ts';
import { HubError, type HubErrorCode } from '../src/shared/types.ts';

/** Vitest runs these cleanups last-first, so databases close before their folder is deleted. */
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-test-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function tempDb(dir = tempDir()): Db {
  const db = openDb(join(dir, 'hub.db'));
  onTestFinished(() => db.close());
  return db;
}

/** Move time forward by changing `clock.now`. */
export function testCtx(dir?: string): Ctx & { clock: { now: number } } {
  const db = tempDb(dir);
  const clock = { now: 1_000_000 };
  const now = () => clock.now;
  return { db, events: createEvents(db, now), now, newId: randomUUID, clock };
}

/** The code of the HubError `fn` throws. Any other outcome fails the test. */
export function codeOf(fn: () => unknown): HubErrorCode {
  let result: unknown;
  try {
    result = fn();
  } catch (error) {
    if (error instanceof HubError) return error.code;
    throw error;
  }
  throw new Error(`Expected a HubError, but got ${JSON.stringify(result)}.`);
}

export function addRoom(db: Db, id: string): void {
  db.sql
    .prepare('INSERT INTO rooms (id, name, project_path, goal, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, id, 'C:\\project', 'goal', 0);
}

export function addAgent(db: Db, id: string, roomId: string): void {
  db.sql
    .prepare('INSERT INTO agents (id, room_id, name, platform, role, mode, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, roomId, id, 'fake', 'builder', 'hub', 0);
}
