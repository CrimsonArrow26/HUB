import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, test, vi, type TestContext } from 'vitest';
import { createAuth } from '../src/server/auth.ts';
import { openDb } from '../src/server/db.ts';
import { createEvents } from '../src/server/events.ts';
import { createFolder, type FolderOptions } from '../src/server/folder.ts';
import { whyNeverCommitted } from '../src/server/git.ts';
import { createMessages } from '../src/server/messages.ts';
import { createNotes } from '../src/server/notes.ts';
import { createRooms } from '../src/server/rooms.ts';
import { nextTurn } from '../src/server/router.ts';
import { createTasks } from '../src/server/tasks.ts';

// Each case runs git dozens of times, and several cases run at once.
vi.setConfig({ testTimeout: 30_000 });
const run = promisify(execFile);
const TEN_MINUTES = 10 * 60 * 1000;
let shared: string;
let env: Record<string, string | undefined>;

beforeAll(async () => {
  shared = mkdtempSync(join(tmpdir(), 'agent-hub-test-'));
  const settings = join(shared, 'gitconfig');
  writeFileSync(settings, '[user]\n\tname = Olive Owner\n\temail = olive@owner.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n');
  // Nothing from this PC's own git settings, or from a git command that runs the tests.
  const kept = Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name));
  env = { ...Object.fromEntries(kept), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: settings };
  const template = join(shared, 'template');
  mkdirSync(join(template, 'apps', 'shop'), { recursive: true });
  await git(template, 'init', '-q');
  write(template, { 'a.txt': 'one\n', 'b.txt': 'two\n', 'apps/shop/main.txt': 'shop\n' });
  await git(template, 'add', '.');
  await git(template, 'commit', '-qm', 'First');
});
afterAll(() => rmSync(shared, { recursive: true, force: true, maxRetries: 5 }));

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, env, windowsHide: true });
  return stdout.replace(/\n$/, '');
}

function write(root: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}

/** Isolated, because these tests run at the same time and can't use the shared clean-up helpers. */
function setup({ onTestFinished }: TestContext, { name = 'shop', options = {} as FolderOptions } = {}) {
  const dir = mkdtempSync(join(shared, 'case-'));
  const project = join(dir, name);
  cpSync(join(shared, 'template'), project, { recursive: true });
  const db = openDb(join(dir, 'data', 'hub.db'));
  onTestFinished(() => db.close());
  db.sql.exec('PRAGMA synchronous = OFF');
  const clock = { now: 1_800_000_000_000 };
  const now = () => clock.now;
  const ctx = { db, events: createEvents(db, now), now, newId: randomUUID };
  const [rooms, tasks, messages, notes] = [createRooms(ctx), createTasks(ctx), createMessages(ctx), createNotes(ctx)];
  const folder = createFolder(ctx, { env, ...options });
  const addRoom = (title = 'Shop', projectPath = project) => rooms.create({ name: title, projectPath, goal: 'Add a cart' }).id;
  const addAgent = (agent: string, roomId: string) =>
    rooms.addAgent({ roomId, name: agent, platform: 'fake', roles: ['planner', 'builder', 'reviewer', 'tester'], mode: 'hub' }).id;
  const addTask = (roomId: string, title = 'Cart') => tasks.create({ roomId, title, detail: 'Details', createdBy: 'user' }).id;
  const room = addRoom();
  const [ann, bob] = [addAgent('Ann', room), addAgent('Bob', room)];
  const task = addTask(room);
  /** Takes the turn, which must be free. */
  async function start(agent = ann, taskId = task): Promise<number> {
    const result = await folder.take(agent, taskId);
    if (!('turn' in result)) throw new Error(`Expected the turn, but got ${JSON.stringify(result)}.`);
    return result.turn;
  }
  const reason = () => rooms.get(room).pausedReason;
  const inbox = (agent: string) => messages.pending(agent).map((message) => message.text);
  const g = (...args: string[]) => git(project, ...args);
  const files = (commit: string) => g('show', '--format=', '--name-only', '-z', commit).then((out) => out.split('\0').filter(Boolean).sort());
  const turnFile = () => JSON.parse(readFileSync(join(project, '.hub', 'turn.json'), 'utf8'));
  return {
    dir, project, db, clock, ctx, rooms, tasks, messages, notes, folder, addRoom, addAgent, addTask, room, ann, bob, task, start,
    reason, inbox, g, files, turnFile,
  };
}
type Setup = ReturnType<typeof setup>;

const snapshot = async ({ g, project }: Setup) => [
  await g('rev-parse', 'HEAD'), await g('symbolic-ref', '-q', 'HEAD'), await g('for-each-ref', 'refs/heads'),
  await g('status', '--porcelain'), readFileSync(join(project, 'a.txt'), 'utf8'),
];

describe.concurrent('notes on this PC only', () => {
  test('git leaves the notes out in every way the work is saved, also when set during a turn', async (t) => {
    const s = setup(t);
    const { folder, room, notes, ann, project } = s;
    const note = (title: string) => notes.add({ roomId: room, by: ann, file: 'risks', title, text: 'Text' });
    const exclude = () => readFileSync(join(project, '.git', 'info', 'exclude'), 'utf8');
    expect(await folder.notesStayHere(room)).toBe(false);
    await folder.open(room);
    const turn = await s.start();
    await folder.setNotesStayHere(room, true);
    await folder.setNotesStayHere(room, true);
    expect(exclude().match(/\.hub\/\*\.md/g)).toHaveLength(1);
    note('One');
    write(project, { 'a.txt': 'ann\n' });
    // The owner's change isn't taken for the agent's.
    expect(await folder.end(turn, 'Work')).toMatchObject({ notices: [], commit: expect.any(String) });
    expect(folder.hookChanges(room)).toEqual([]);
    expect(await s.files('HEAD')).toEqual(['a.txt']);
    expect(await s.g('status', '--porcelain', '-uall')).toBe('');
    expect(await folder.merge(room, { evenIfUnfinished: true })).toMatchObject({ ok: true });
    await folder.close(room);
    expect(await s.g('log', '--all', '--format=', '--name-only')).not.toContain('.hub');
    expect(readFileSync(join(project, '.hub', 'risks.md'), 'utf8')).toContain('One');

    // Back to committing them. From then on it can't be undone by the setting.
    await folder.setNotesStayHere(room, false);
    expect(exclude()).not.toContain('*.md');
    expect(exclude()).toContain('turn.json');
    await folder.open(room);
    const next = await s.start();
    write(project, { 'a.txt': 'more\n' });
    await folder.end(next, 'More');
    expect(await s.files('HEAD')).toEqual(['.hub/risks.md', 'a.txt']);
    await expect(folder.setNotesStayHere(room, true)).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('.hub/risks.md') });
    expect(await folder.notesStayHere(room)).toBe(false);
  });

  test('a project in a subfolder, and one whose own rules ignore .hub', async (t) => {
    const s = setup(t);
    const shop = s.addRoom('Sub', join(s.project, 'apps', 'shop'));
    await s.folder.setNotesStayHere(shop, true);
    expect(await s.folder.notesStayHere(shop)).toBe(true);
    expect(await s.folder.notesStayHere(s.room)).toBe(false);
    write(s.project, { '.gitignore': '.hub/\n' });
    expect(await s.folder.notesStayHere(s.room)).toBe(true);
    await expect(s.folder.setNotesStayHere(s.room, false)).rejects.toMatchObject({ code: 'conflict' });
  });
});

describe.concurrent('turns', () => {
  test('two agents taking the turn: exactly one gets it, the other is queued and woken next', async (t) => {
    const s = setup(t);
    const { folder, ann, bob, task, room, project } = s;
    await expect(folder.take(ann, task)).rejects.toMatchObject({ code: 'conflict' });
    writeFileSync(join(project, '.git', 'info', 'exclude'), '*.log');
    expect(await folder.open(room)).toMatchObject({ branch: 'hub/shop', startBranch: 'main' });

    const other = s.addTask(room, 'Docs');
    const results = await Promise.all([folder.take(ann, task), folder.take(bob, other)]);
    expect(results).toEqual([{ turn: 1 }, { waitingFor: ann }]);
    expect(await folder.take(ann, task)).toEqual({ turn: 1 });
    expect(folder.holder(room)).toMatchObject({ turn: 1, agentId: ann, taskId: task, ending: false });
    // turn.json matches the database, editing it changes nothing, and git ignores it.
    expect(s.turnFile()).toMatchObject({ turn: 1, branch: 'hub/shop', holder: { agent: 'Ann', task }, waiting: [{ agent: 'Bob', task: other }] });
    writeFileSync(join(project, '.hub', 'turn.json'), '{"turn":99,"holder":{"agent":"Bob"}}');
    expect(() => folder.check(bob, 1)).toThrow(expect.objectContaining({ code: 'stale_lease' }));
    folder.check(ann, 1);
    expect(await s.g('status', '--porcelain', '-uall')).toBe('');
    expect(readFileSync(join(project, '.git', 'info', 'exclude'), 'utf8')).toBe('*.log\n/.hub/turn.json*\n');

    // Each commit names its agent as author, and an older turn can't commit.
    write(project, { 'a.txt': 'ann\n', 'ünï code/new file.txt': 'x\n' });
    const saved = await folder.end(1, 'Add the cart\nWith a total');
    expect(saved).toEqual({ commit: expect.stringMatching(/^[0-9a-f]{40}$/), leftOut: [], notices: [] });
    expect(await s.g('log', '-1', '--format=%an|%ae|%cn|%s|%at')).toBe('Ann|ann@agent-hub.invalid|Agent Hub|Add the cart|1800000000');
    expect(await s.g('log', '-1', '--format=%B')).toContain(`With a total\n\nHub-Task: ${task}\nHub-Turn: 1`);
    expect(await s.files('HEAD')).toEqual(['a.txt', 'ünï code/new file.txt']);
    expect(folder.holder(room)).toMatchObject({ turn: 2, agentId: bob });
    expect(s.inbox(bob).at(-1)).toContain('turn 2');
    expect(s.turnFile()).toMatchObject({ turn: 2, holder: { agent: 'Bob' }, waiting: [] });
    await expect(folder.end(1, 'Late')).rejects.toMatchObject({ code: 'stale_lease' });
    expect(() => folder.check(ann, 1)).toThrow();

    // Nothing changed, so there is no commit. Releasing passes the turn on or leaves the queue.
    expect((await folder.end(2, 'Nothing')).commit).toBeUndefined();
    await s.start(ann);
    await folder.take(bob, other);
    await folder.release(bob);
    expect(folder.waiting(room)).toEqual([]);
    write(project, { 'b.txt': 'half\n' });
    await folder.release(ann);
    expect(await s.g('log', '-1', '--format=%s')).toBe('Unfinished work by Ann');
    expect(folder.holder(room)).toBeUndefined();
    expect(s.ctx.events.after(room, 0, 999).filter((event) => event.type === 'folder_turn.updated').at(-1)?.data).toMatchObject({
      holder: null, waiting: [], ended: { turn: 3, commit: await s.g('rev-parse', 'HEAD') },
    });
  });

  test('an agent can have the folder to answer a message, without a task', async (t) => {
    const s = setup(t);
    const { folder, room, ann, bob, task } = s;
    await folder.open(room);
    expect(await folder.take(ann, null)).toEqual({ turn: 1 });
    await folder.take(bob, task);
    expect(s.turnFile()).toMatchObject({ holder: { agent: 'Ann', task: null, title: 'answering a message' } });
    // It keeps the folder for as long as it is answering.
    s.rooms.setAgentStatus(ann, 'working');
    s.clock.now += TEN_MINUTES;
    await folder.expire();
    expect(folder.holder(room)?.agentId).toBe(ann);
    write(s.project, { 'b.txt': 'by mistake\n' });
    s.rooms.setAgentStatus(ann, 'idle');
    await folder.expire();
    expect(folder.holder(room)?.agentId).toBe(bob);
    expect((await s.g('log', '-1', '--format=%s|%b')).trim()).toBe('Changes by Ann while answering a message|Hub-Turn: 1');
  });

  test('order function chooses who is next, and counts passes', async (t) => {
    const s = setup(t, { options: { order: nextTurn } });
    const cat = s.addAgent('Cat', s.room);
    const [slow, needed] = [s.addTask(s.room, 'Slow'), s.addTask(s.room, 'Needed')];
    s.tasks.create({ roomId: s.room, title: 'Later', detail: 'x', createdBy: 'user', dependsOn: [needed] });
    await s.folder.open(s.room);
    const turn = await s.start();
    await s.folder.take(s.bob, slow);
    const since = s.clock.now++;
    await s.folder.take(cat, needed);
    await s.folder.end(turn, 'Done');
    expect(s.folder.holder(s.room)?.agentId).toBe(cat);
    expect(s.folder.waiting(s.room)).toEqual([{ agentId: s.bob, since, passes: 1, changesRequested: false, unblocks: 0 }]);
  });

  test('reader never sees a half-written turn.json', async (t) => {
    const s = setup(t);
    await s.folder.open(s.room);
    let running = true;
    let reads = 0;
    const reader = (async () => {
      while (running) {
        const text = await readFile(join(s.project, '.hub', 'turn.json'), 'utf8').catch((error) => {
          if (['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) return null;
          throw error;
        });
        if (text === null) continue;
        expect(JSON.parse(text)).toHaveProperty('waiting');
        reads++;
      }
    })();
    for (let i = 0; i < 4; i++) {
      const turn = await s.start();
      await s.folder.end(turn, 'Done');
    }
    running = false;
    await reader;
    expect(reads).toBeGreaterThan(20);
    expect(readdirSync(join(s.project, '.hub'))).toEqual(['turn.json']);
  });

  test('expired turn stops the agent, then saves its unfinished work', async (t) => {
    const calls: string[] = [];
    let fails = true;
    const s: Setup = setup(t, {
      options: {
        stopAgent: async (agentId, turn) => {
          calls.push(`${agentId} ${turn}`);
          if (fails) throw new Error('no');
          write(s.project, { 'late.txt': 'written while stopping\n' });
        },
      },
    });
    await s.folder.open(s.room);
    s.tasks.assign(s.task, s.ann);
    s.tasks.claim(s.ann, s.task);
    const turn = await s.start();
    write(s.project, { 'a.txt': 'half\n' });
    s.clock.now += TEN_MINUTES - 1;
    await s.folder.expire();
    expect(calls).toEqual([]);
    s.clock.now += 1;
    await s.folder.expire();
    // It could not be stopped, so nothing is committed and nobody else starts.
    expect([calls.length, s.reason()]).toEqual([1, expect.stringContaining('Ann could not be stopped')]);
    expect(await s.g('log', '-1', '--format=%s')).toBe('First');
    await expect(s.folder.end(turn, 'Late')).rejects.toMatchObject({ code: 'stale_lease' });

    fails = false;
    s.rooms.setPaused(s.room, null);
    await s.folder.next(s.room);
    expect(calls).toEqual([`${s.ann} ${turn}`, `${s.ann} ${turn}`]);
    expect(await s.g('log', '-1', '--format=%an|%s')).toBe('Ann|Unfinished work by Ann');
    expect(await s.files('HEAD')).toEqual(['a.txt', 'late.txt']);
    expect(await s.start(s.bob)).toBe(turn + 1);
  });

  test('change made between turns pauses the room and is not committed until the owner keeps it', async (t) => {
    const s = setup(t);
    await s.folder.open(s.room);
    const first = await s.start();
    write(s.project, { 'a.txt': 'ann\n' });
    await s.folder.end(first, 'Work');
    const last = await s.g('rev-parse', 'HEAD');

    // Notes and files that are never committed don't count.
    write(s.project, { '.hub/risks.md': 'By hand\n', '.env': 'KEY=1\n' });
    const onlyNotes = await s.folder.end(await s.start(), 'Only notes');
    expect(onlyNotes).toMatchObject({ leftOut: [{ path: '.env' }] });
    // The agent changed nothing itself, so the notes wait for the next commit.
    expect([onlyNotes.commit, await s.g('rev-parse', 'HEAD')]).toEqual([undefined, last]);

    write(s.project, { 'b.txt': 'owner\n' });
    expect(await s.folder.take(s.bob, s.task)).toEqual({ waitingFor: 'user' });
    expect(s.reason()).toContain('b.txt');
    expect(await s.g('log', '-1', '--format=%s')).toBe('Work');
    // Undone by the owner: the waiting agent goes on.
    write(s.project, { 'b.txt': 'two\n' });
    s.rooms.setPaused(s.room, null);
    await s.folder.next(s.room);
    expect(s.folder.holder(s.room)?.agentId).toBe(s.bob);
    await s.folder.end(s.folder.holder(s.room)!.turn, 'Nothing');

    // Kept: a commit by the owner, on top of one the owner made without the hub.
    write(s.project, { 'c.txt': 'mine\n' });
    await s.g('add', 'c.txt');
    await s.g('commit', '-qm', 'By hand');
    write(s.project, { 'b.txt': 'owner\n' });
    expect(await s.folder.take(s.bob, s.task)).toEqual({ waitingFor: 'user' });
    expect(s.reason()).toContain('changed outside a turn');
    await s.folder.keep(s.room);
    expect(await s.g('log', '-2', '--format=%an|%s')).toBe('Olive Owner|Keep changes made outside a turn\nOlive Owner|By hand');
    expect([s.reason(), s.folder.holder(s.room)?.agentId]).toEqual([null, s.bob]);
    await s.folder.end(s.folder.holder(s.room)!.turn, 'Nothing');

    // Only staged, or on another branch.
    write(s.project, { 'a.txt': 'staged\n' });
    await s.g('add', 'a.txt');
    write(s.project, { 'a.txt': 'ann\n' });
    await s.folder.take(s.ann, s.task);
    expect(s.reason()).toContain('staged');
    await s.g('reset', '-q');
    await s.g('switch', '-q', 'main');
    s.rooms.setPaused(s.room, null);
    await s.folder.next(s.room);
    expect(s.reason()).toContain('"main"');
    expect(await s.g('rev-parse', 'main')).not.toBe(last);
  });
});

describe.concurrent('opening', () => {
  test('room will not start in a dirty checkout, or halfway through a merge, and touches nothing', async (t) => {
    const s = setup(t);
    const refused = async (text: string) => {
      const before = await snapshot(s);
      await expect(s.folder.open(s.room)).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining(text) });
      expect(await snapshot(s)).toEqual(before);
      expect(existsSync(join(s.project, '.hub'))).toBe(false);
    };
    write(s.project, { 'a.txt': 'edited\n' });
    await refused('a.txt');
    await s.g('add', 'a.txt');
    await refused('a.txt');
    await s.g('reset', '-q', '--hard');
    write(s.project, { 'new.txt': 'x\n' });
    await refused('new.txt');
    rmSync(join(s.project, 'new.txt'));
    await s.g('update-index', '--assume-unchanged', 'b.txt');
    write(s.project, { 'b.txt': 'hidden\n' });
    await refused('hide');
    await s.g('update-index', '--no-assume-unchanged', 'b.txt');
    write(s.project, { 'b.txt': 'two\n' });
    writeFileSync(join(s.project, '.git', 'MERGE_HEAD'), `${await s.g('rev-parse', 'HEAD')}\n`);
    await refused('merge');
    rmSync(join(s.project, '.git', 'MERGE_HEAD'));
    await s.g('checkout', '-q', '--detach');
    await expect(s.folder.open(s.room)).rejects.toThrow('detached');
  });

  test('second active room in the same folder is refused, however the path is written', async (t) => {
    const s = setup(t);
    await s.folder.open(s.room);
    const link = join(s.dir, 'link');
    symlinkSync(s.project, link, 'junction');
    for (const path of [s.project.toUpperCase(), `${s.project}\\`, link, join(s.project, 'apps', 'shop')]) {
      await expect(s.folder.open(s.addRoom('Other', path))).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('"Shop"') });
    }
    // Closing frees the folder. The first room later goes on with its own branch, and a namesake gets another.
    const turn = await s.start();
    write(s.project, { 'a.txt': 'shop\n' });
    await s.folder.end(turn, 'Work');
    s.notes.add({ roomId: s.room, by: s.ann, file: 'risks', title: 'Late', text: 'After the turn' });
    expect(await s.folder.close(s.room)).toEqual({ branch: 'main' });
    expect(readFileSync(join(s.project, 'a.txt'), 'utf8')).toBe('one\n');
    const namesake = s.addRoom('SHOP');
    expect(await s.folder.open(namesake)).toMatchObject({ branch: 'hub/shop-2' });
    await s.folder.close(namesake);
    expect(await s.folder.open(s.room)).toMatchObject({ branch: 'hub/shop', startBranch: 'main' });
    expect(readFileSync(join(s.project, 'a.txt'), 'utf8')).toBe('shop\n');
    expect(await s.g('log', '-1', '--format=%an|%s')).toBe('Agent Hub|Update shared notes');
    await s.start();
  });

  test('path with spaces works, and unusable folders give a clear message', async (t) => {
    const s = setup(t, { name: 'My Shöp [1] #x' });
    const inside = s.addRoom('Größe / nul?', join(s.project, 'apps', 'shop'));
    expect(await s.folder.open(inside)).toEqual({ root: realpathSync.native(s.project), branch: 'hub/größe-nul', startBranch: 'main' });
    const agent = s.addAgent('Eve', inside);
    const turn = await s.start(agent, s.addTask(inside));
    // A subfolder shares its repository's branch, so changes anywhere in it are committed.
    write(s.project, { 'a.txt': 'top\n', 'apps/shop/main.txt': 'inner\n' });
    const { commit } = await s.folder.end(turn, 'Both');
    expect(await s.files(commit!)).toEqual(['a.txt', 'apps/shop/main.txt']);
    expect(existsSync(join(s.project, 'apps', 'shop', '.hub', 'turn.json'))).toBe(true);
    expect(await s.g('status', '--porcelain', '-uall')).toBe('');

    const empty = join(s.dir, 'empty');
    mkdirSync(empty);
    await expect(s.folder.open(s.addRoom('A', empty))).rejects.toThrow('not a git repository');
    await git(empty, 'init', '-q');
    await expect(s.folder.open(s.addRoom('B', empty))).rejects.toThrow('no commits yet');
    await expect(s.folder.open(s.addRoom('C', join(s.dir, 'missing')))).rejects.toThrow('does not exist');
    await s.folder.close(inside);
    mkdirSync(join(s.project, 'fresh'));
    await expect(s.folder.open(s.addRoom('D', join(s.project, 'fresh')))).rejects.toThrow("isn't a repository of its own");
  });
});

describe.concurrent('saving', () => {
  test('.env and other secret files are never committed, also when nested or force-added by the agent', async (t) => {
    const s = setup(t);
    const token = createAuth(s.db, join(s.dir, 'data')).issueAgent(s.ann);
    await s.folder.open(s.room);
    const turn = await s.start();
    const secret = ['.env', 'apps/.ENV.local', 'apps/shop/.env.d/x', '.agents/mcp_config.json', 'keys/id_rsa', 'server.PEM', 'mcp.json'];
    write(s.project, Object.fromEntries([...secret, 'ok.txt', 'environment.ts'].map((name) => [name, 'x\n'])));
    write(s.project, { 'mcp.json': `{"Authorization":"Bearer ${token}"}` });
    await s.g('add', '-f', '.');
    await s.g('commit', '-qm', 'Everything');
    // Another repository, a link out of the project, and a name only Windows' long paths allow.
    await git(s.dir, 'init', '-q', join(s.project, 'vendor'));
    write(s.project, { 'vendor/v.txt': 'x\n' });
    write(s.dir, { 'outside/private.txt': 'x\n' });
    symlinkSync(join(s.dir, 'outside'), join(s.project, 'link'), 'junction');
    writeFileSync(`\\\\?\\${join(s.project, 'nul')}`, 'x\n');

    const { commit, leftOut, notices, held } = await s.folder.end(turn, 'Work');
    expect(await s.files(commit!)).toEqual(['environment.ts', 'ok.txt']);
    expect(leftOut.map(({ path }) => path).sort()).toEqual([...secret.filter((name) => !name.startsWith('.agents')), 'link/private.txt', 'nul', 'vendor/'].sort());
    // This one can start programs, so the owner decides.
    expect(held).toEqual(['.agents/mcp_config.json']);
    expect(notices).toEqual([expect.stringContaining('changed the branch itself'), expect.stringContaining('.agents/mcp_config.json')]);
    expect(await s.g('log', '--format=%an|%s')).toBe('Ann|Work\nOlive Owner|First');
    expect(await s.g('log', '--all', '--format=%s', '--', '.env')).toBe('');
    // They stay in the folder, and don't pause the next turn.
    expect(existsSync(join(s.project, '.env'))).toBe(true);
    await s.start();
    rmSync(`\\\\?\\${join(s.project, 'nul')}`);
    expect(['src/env.ts', 'a/token.ts', 'console.log', 'docs/keys.md'].map(whyNeverCommitted)).toEqual(Array(4).fill(undefined));
  });

  test('nothing in the project starts a program, and changed git settings wait for the owner', async (t) => {
    const s = setup(t);
    const ran = join(s.dir, 'ran.txt');
    const command = `echo x >> '${ran.replaceAll('\\', '/')}'`;
    const hook = `#!/bin/sh\n${command}\n`;
    const plant = async (name: string, filter: string) => {
      const events = ['pre-commit', 'post-commit', 'reference-transaction', 'post-index-change', 'post-checkout', 'commit-msg'];
      for (const event of events) {
        write(s.project, { [`.git/hooks/${event}`]: hook });
        await s.g('config', '--add', `hook.${name}.event`, event);
      }
      for (const key of [
        `hook.${name}.command`, 'core.fsmonitor', 'core.sshCommand', 'core.editor', 'core.pager', 'diff.external', 'diff.x.textconv',
        'diff.x.command', `filter.${filter}.clean`, `filter.${filter}.smudge`, `filter.${filter}.process`, 'gpg.program', 'credential.helper',
      ]) await s.g('config', key, command);
      await s.g('config', 'commit.gpgSign', 'true');
    };
    // The plant is real: without the hub's precautions it runs.
    await plant('owner', 'unused');
    await s.g('-c', 'core.fsmonitor=false', 'update-ref', 'refs/heads/try', 'HEAD');
    expect(existsSync(ran)).toBe(true);
    rmSync(ran);
    const config = readFileSync(join(s.project, '.git', 'config'), 'utf8');

    await s.folder.open(s.room);
    const exclude = readFileSync(join(s.project, '.git', 'info', 'exclude'), 'utf8');
    const turn = await s.start();
    await plant('agent', 'x=y');
    write(s.project, {
      '.git/hooks/pre-push': hook, '.git/info/exclude': '*\n', '.git/info/attributes': '* filter=x=y diff=x\n',
      '.gitattributes': '* diff=x\na.txt filter=x=y\n', 'a.txt': 'changed\n', 'new.txt': 'x\n',
    });
    rmSync(ran, { force: true });
    const { commit, notices, held } = await s.folder.end(turn, 'Work');
    expect(await s.files(commit!)).toEqual(['.gitattributes', 'a.txt', 'new.txt']);
    expect((await s.folder.diff(s.task)).text).toContain('+changed');
    expect(existsSync(ran)).toBe(false);
    expect(notices).toEqual([expect.stringContaining('hooks/pre-push')]);
    expect(held).toEqual(expect.arrayContaining(['.git/config', '.git/hooks/pre-push', '.git/info/attributes', '.git/info/exclude']));
    expect(s.messages && s.ctx.events.after(s.room, 0, 999).some((event) => JSON.stringify(event.data).includes('hooks/pre-push'))).toBe(true);
    expect(readFileSync(join(s.project, '.git', 'config'), 'utf8')).toBe(config);
    expect(readFileSync(join(s.project, '.git', 'info', 'exclude'), 'utf8')).toBe(exclude);
    expect([existsSync(join(s.project, '.git/hooks/pre-push')), existsSync(join(s.project, '.git/info/attributes'))]).toEqual([false, false]);
    expect(readFileSync(join(s.dir, 'data', 'folders', s.room, 'kept', `turn-${turn}`, 'hooks', 'pre-push'), 'utf8')).toBe(hook);

    // A project filter that is really used is refused when a room starts, because leaving it out could commit plain secrets.
    expect(await s.folder.close(s.room)).toMatchObject({ branch: 'main' });
    await s.g('config', 'filter.crypt.clean', command);
    await s.g('-c', 'core.hooksPath=/dev/null', 'config', '--remove-section', 'hook.owner');
    rmSync(join(s.project, '.git', 'hooks'), { recursive: true });
    for (const key of ['core.fsmonitor', 'commit.gpgSign']) await s.g('config', '--unset', key);
    write(s.project, { '.gitattributes': 'a.txt filter=crypt\n' });
    await s.g('-c', 'filter.crypt.clean=', 'add', '.gitattributes');
    await s.g('commit', '-qm', 'Filter');
    rmSync(ran, { force: true });
    await expect(s.folder.open(s.addRoom('Crypt'))).rejects.toThrow('filter "crypt"');
    expect(existsSync(ran)).toBe(false);
  });

  test('agent that switched branch or left a merge open', async (t) => {
    const s = setup(t);
    await s.folder.open(s.room);
    let turn = await s.start();
    write(s.project, { 'a.txt': 'ann\n' });
    await s.g('switch', '-qc', 'my-idea');
    await s.g('commit', '-qam', 'Mine');
    write(s.project, { 'b.txt': 'ann\n' });
    const { commit } = await s.folder.end(turn, 'Work');
    expect(await s.files(commit!)).toEqual(['a.txt', 'b.txt']);
    expect([await s.g('symbolic-ref', '--short', 'HEAD'), await s.g('rev-parse', 'HEAD')]).toEqual(['hub/shop', commit]);
    expect(await s.g('status', '--porcelain')).toBe('');

    // Another branch holds other files, so committing them would undo the room's work.
    turn = await s.start();
    write(s.project, { 'c.txt': 'more\n' });
    await s.g('switch', '-q', 'main');
    await expect(s.folder.end(turn, 'Work')).rejects.toThrow('git switch hub/shop');
    s.clock.now += TEN_MINUTES;
    await s.folder.expire();
    expect(s.reason()).toContain('git switch hub/shop');
    expect([await s.g('rev-parse', 'hub/shop'), await s.g('log', '-1', '--format=%s', 'main')]).toEqual([commit, 'First']);
    await s.g('switch', '-q', 'hub/shop');
    writeFileSync(join(s.project, '.git', 'MERGE_HEAD'), `${commit}\n`);
    await expect(s.folder.keep(s.room)).rejects.toThrow('merge is in progress');
    rmSync(join(s.project, '.git', 'MERGE_HEAD'));
    s.rooms.setPaused(s.room, null);
    await s.folder.next(s.room);
    expect(await s.g('log', '-1', '--format=%s')).toBe('Unfinished work by Ann');
    expect(await s.files('HEAD')).toEqual(['c.txt']);
  });

  test('notes are committed with the work, and changes made to them without the hub are reported, not undone', async (t) => {
    const s = setup(t);
    await s.folder.open(s.room);
    const add = (title: string) => s.notes.add({ roomId: s.room, by: s.bob, file: 'decisions', title, text: 'Because\n\n## Not a heading' });
    add('Before');
    let turn = await s.start();
    add('During');
    s.notes.add({ roomId: s.room, by: s.bob, file: 'findings', title: 'New file', text: 'Fact' });
    write(s.project, { 'a.txt': 'x\n' });
    const first = await s.folder.end(turn, 'Work');
    expect(first.notices).toEqual([]);
    expect(await s.files(first.commit!)).toEqual(['.hub/decisions.md', '.hub/findings.md', 'a.txt']);

    turn = await s.start();
    const path = join(s.project, '.hub', 'decisions.md');
    const forged = readFileSync(path, 'utf8').replace('Before', 'Forged');
    writeFileSync(path, forged);
    write(s.project, { '.hub/extra.md': 'x\n' });
    add('After the edit');
    const second = await s.folder.end(turn, 'Edit');
    expect(second.notices).toEqual([expect.stringMatching(/Ann's turn.*\.hub\/decisions\.md, \.hub\/extra\.md/)]);
    expect(readFileSync(path, 'utf8').startsWith(forged)).toBe(true);
  });

  test('crash at any point is put right without a second commit', { timeout: 90_000 }, async (t) => {
    const s = setup(t);
    await s.folder.open(s.room);
    const crash = async (fn: () => Promise<unknown>) => {
      s.db.sql.exec("CREATE TRIGGER crash BEFORE UPDATE OF last_commit ON folders BEGIN SELECT RAISE(ABORT, 'crash'); END");
      await expect(fn()).rejects.toThrow('crash');
      s.db.sql.exec('DROP TRIGGER crash');
    };
    const recovered = async (count: number, taskId = s.task) => {
      await createFolder(s.ctx, { env }).recover();
      expect([s.reason(), s.folder.holder(s.room)]).toEqual([null, undefined]);
      const commits = (await s.g('log', '--first-parent', '--format=%H', 'hub/shop')).split('\n');
      expect(commits).toHaveLength(count + 1);
      expect(s.folder.commitOf(taskId)).toBe(commits[0]);
      expect(await s.g('status', '--porcelain')).toBe('');
      return commits[0]!;
    };
    // Committed, not recorded.
    let turn = await s.start();
    write(s.project, { 'a.txt': '1\n' });
    await crash(() => s.folder.end(turn, 'One'));
    let last = await recovered(1);
    // Recorded, not committed; the owner's later change isn't taken for the agent's.
    turn = await s.start();
    write(s.project, { 'a.txt': '2\n' });
    await crash(() => s.folder.end(turn, 'Two'));
    const made = await s.g('rev-parse', 'HEAD');
    await s.g('update-ref', 'refs/heads/hub/shop', last);
    expect(await recovered(2)).toBe(made);
    // The commit itself was lost, but the files are still there.
    last = made;
    turn = await s.start();
    write(s.project, { 'a.txt': '3\n' });
    await crash(() => s.folder.end(turn, 'Three'));
    const lost = await s.g('rev-parse', 'HEAD');
    await s.g('update-ref', 'refs/heads/hub/shop', last);
    rmSync(join(s.project, '.git', 'objects', lost.slice(0, 2), lost.slice(2)), { force: true });
    await recovered(3);
    // A turn that was still going goes on.
    turn = await s.start();
    await createFolder(s.ctx, { env }).recover();
    s.folder.check(s.ann, turn);
    await s.folder.end(turn, 'Nothing');
    // A merge that moved the branch but wasn't recorded, then one that did neither.
    for (const undo of [false, true]) {
      if (undo) {
        turn = await s.start();
        write(s.project, { 'a.txt': '4\n' });
        await s.folder.end(turn, 'Four');
      }
      const main = await s.g('rev-parse', 'main');
      await crash(() => s.folder.merge(s.room, { evenIfUnfinished: true }));
      const merged = await s.g('rev-parse', 'main');
      if (undo) await s.g('update-ref', 'refs/heads/main', main);
      await createFolder(s.ctx, { env }).recover();
      expect([await s.g('rev-parse', 'main'), s.reason()]).toEqual([merged, null]);
    }
  });
});

describe.concurrent('results', () => {
  test("diff shows only the task's own commits, up to a size", async (t) => {
    const s = setup(t);
    const other = s.addTask(s.room, 'Other');
    await s.folder.open(s.room);
    const build = async (taskId: string, files: Record<string, string>) => {
      const turn = await s.start(s.ann, taskId);
      write(s.project, files);
      return (await s.folder.end(turn, 'Work')).commit;
    };
    expect(await s.folder.diff(s.task)).toEqual({ commits: [], text: '', cut: false });
    const first = await build(s.task, { 'a.txt': 'mine\n' });
    await build(other, { 'b.txt': 'theirs\n' });
    const last = await build(s.task, { 'c.txt': 'é'.repeat(5000) });
    const { commits, text, cut } = await s.folder.diff(s.task);
    expect([commits.map(({ commit }) => commit), cut, s.folder.commitOf(s.task)]).toEqual([[first, last], false, last]);
    expect(text).toMatch(/-one\n\+mine[^]*c\.txt/);
    expect(text).not.toContain('theirs');
    const short = await s.folder.diff(s.task, 1500);
    expect(short.cut).toBe(true);
    expect(Buffer.byteLength(short.text)).toBeLessThanOrEqual(1500);
    expect(short.text).not.toContain('\ufffd');
  });

  test('merge lists unfinished tasks, and a conflict or dirty checkout changes nothing', async (t) => {
    const s = setup(t);
    await s.folder.open(s.room);
    const turn = await s.start();
    write(s.project, { 'a.txt': 'room\n' });
    expect(await s.folder.merge(s.room)).toMatchObject({ ok: false, reason: expect.stringContaining('Ann') });
    await s.folder.end(turn, 'Work');
    expect(await s.folder.merge(s.room)).toEqual({ ok: false, reason: '1 task is not finished.', unfinished: [{ id: s.task, title: 'Cart', status: 'open' }] });
    s.db.sql.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(s.task);

    const refused = async (text: string) => {
      const before = await snapshot(s);
      expect(await s.folder.merge(s.room)).toEqual({ ok: false, reason: expect.stringContaining(text) });
      expect(await snapshot(s)).toEqual(before);
    };
    write(s.project, { 'b.txt': 'dirty\n' });
    await refused('b.txt');
    write(s.project, { 'b.txt': 'two\n' });

    // The owner's branch moves on, first with a conflict, then without one.
    const start = await s.g('rev-parse', 'main');
    const commitOnMain = async (file: string) => {
      const other = join(s.dir, `tree-${file}`);
      await s.g('worktree', 'add', '-q', other, 'main');
      write(other, { [file]: 'main\n' });
      await git(other, 'commit', '-qam', 'On main');
      await refused('another worktree');
      await s.g('worktree', 'remove', '--force', other);
    };
    await commitOnMain('a.txt');
    await refused('a.txt');
    await s.g('update-ref', 'refs/heads/main', start);
    await commitOnMain('b.txt');
    s.notes.add({ roomId: s.room, by: s.ann, file: 'risks', title: 'Late', text: 'After the turn' });

    const { ok, commit } = await s.folder.merge(s.room);
    expect([ok, await s.g('rev-parse', 'main')]).toEqual([true, commit]);
    expect(await s.g('show', 'main:a.txt', 'main:b.txt')).toBe('room\nmain');
    expect(await s.g('show', 'main:.hub/risks.md')).toContain('Late');
    expect(await s.g('log', '-1', '--format=%an|%s', 'main')).toBe('Olive Owner|Merge room "Shop"');
    expect(s.tasks.get(s.task).mergedAt).toBe(s.clock.now);
    expect([await s.g('symbolic-ref', '--short', 'HEAD'), await s.g('status', '--porcelain')]).toEqual(['hub/shop', '']);
    await refused('nothing new');
  });
});
