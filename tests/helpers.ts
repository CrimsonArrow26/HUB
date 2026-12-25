import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import { openDb, type Db } from '../src/server/db.ts';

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
