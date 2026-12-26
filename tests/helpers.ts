import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import { createServices } from '../src/server/services.ts';
import { createUsage, type Adapters } from '../src/server/usage.ts';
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

/** A project under git with one commit on `main`, and an environment without this PC's own git settings. */
export function gitProject(dir: string, files: Record<string, string> = { 'a.txt': 'one\n' }) {
  const project = tempProject(dir);
  const settings = join(dir, 'gitconfig');
  writeFileSync(settings, '[user]\n\tname = Olive Owner\n\temail = olive@owner.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n');
  const kept = Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name));
  const env: Record<string, string | undefined> = { ...Object.fromEntries(kept), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: settings };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, env, windowsHide: true, encoding: 'utf8' }).trimEnd();
  for (const [name, text] of Object.entries(files)) writeFileSync(join(project, name), text);
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'First');
  return { project, env, git };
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

/** A running server on a free port, with one room. It stops when the test ends. `git` starts the room in a real project. */
export async function testServer({ git = false, adapters = new Map() as Adapters } = {}) {
  const dir = tempDir();
  const ctx = testCtx(dir);
  const auth = createAuth(ctx.db, dir);
  const env = git ? gitProject(dir).env : process.env;
  let url = '';
  const services = createServices({ ...ctx, auth }, { dataDir: dir, env, hubUrl: () => url, adapters });
  const app = buildServer({ ...ctx, auth }, services);
  url = await startServer(app, await reservePort(0));
  onTestFinished(async () => {
    await services.close();
    await app.close();
  });

  const rooms = createRooms(ctx);
  const room = rooms.create({ name: 'Shop', projectPath: tempProject(dir), goal: 'Add a cart' }).id;
  const tasks = createTasks(ctx);
  if (git) await services.folder.open(room);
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
    ctx, auth, app, url, api, rooms, services, project: rooms.get(room).projectPath, messages: createMessages(ctx), tasks, notes: createNotes(ctx),
    usage: createUsage(ctx), room, addAgent,
  };
}
