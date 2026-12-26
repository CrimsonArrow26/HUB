import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import { createAuth } from '../src/server/auth.ts';
import { openDb, type Db } from '../src/server/db.ts';
import { createEvents } from '../src/server/events.ts';
import { buildServer, reservePort, startServer } from '../src/server/http.ts';
import { createMessages } from '../src/server/messages.ts';
import { createNotes } from '../src/server/notes.ts';
import { createRooms, type Ctx } from '../src/server/rooms.ts';
import { createTasks } from '../src/server/tasks.ts';
import { createUsage } from '../src/server/usage.ts';
import { HubError, type HubErrorCode, type Level, type Role } from '../src/shared/types.ts';

/** Vitest runs these cleanups last-first, so databases close before their folder is deleted. */
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-test-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** An empty project folder, where the hub can put its notes. */
export function tempProject(dir = tempDir()): string {
  const project = join(dir, 'shop');
  mkdirSync(project, { recursive: true });
  return project;
}

export function tempDb(dir = tempDir()): Db {
  const db = openDb(join(dir, 'hub.db'));
  onTestFinished(() => db.close());
  return db;
}

/** Move time forward by changing `clock.now`. */
export function testCtx(dir?: string): Ctx & { clock: { now: number } } {
  const db = tempDb(dir);
  // These tests don't pull the plug, so skip waiting for the disk on every commit.
  db.sql.exec('PRAGMA synchronous = OFF');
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
    .prepare('INSERT INTO agents (id, room_id, name, platform, roles, mode, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, roomId, id, 'fake', '["builder"]', 'hub', 0);
}

/** A running server on a free port, with one room. It stops when the test ends. */
export async function testServer() {
  const dir = tempDir();
  const ctx = testCtx(dir);
  const auth = createAuth(ctx.db, dir);
  const app = buildServer({ ...ctx, auth });
  const url = await startServer(app, await reservePort(0));
  onTestFinished(() => app.close());

  const rooms = createRooms(ctx);
  const room = rooms.create({ name: 'Shop', projectPath: tempProject(dir), goal: 'Add a cart' }).id;
  const tasks = createTasks(ctx);
  /** Strong unless told otherwise, so routing has nothing to report. */
  const addAgent = (name: string, roles: Role[], roomId = room, level: Level = 'strong') => {
    const agent = rooms.addAgent({ roomId, name, platform: 'fake', roles, mode: 'joined', level });
    tasks.route(roomId);
    return { id: agent.id, token: auth.issueAgent(agent.id) };
  };
  /** Sends JSON as the owner, unless given another token. */
  async function api(method: string, path: string, body?: unknown, token = auth.uiToken()) {
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as any };
  }
  return {
    ctx, auth, app, url, api, rooms, messages: createMessages(ctx), tasks, notes: createNotes(ctx),
    usage: createUsage(ctx), room, addAgent,
  };
}
