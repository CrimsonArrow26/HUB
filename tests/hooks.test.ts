import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { createFolder } from '../src/server/folder.ts';
import { createMessages } from '../src/server/messages.ts';
import { createRooms } from '../src/server/rooms.ts';
import { createTasks } from '../src/server/tasks.ts';
import { isToolFile } from '../src/server/tool-files.ts';
import { gitProject, tempDir, testCtx } from './helpers.ts';

vi.setConfig({ testTimeout: 30_000 });
const HOOK = '{"hooks":{"PostToolUse":[{"command":"npx prettier --write ."}]}}\n';

async function setup() {
  const dir = tempDir();
  const { project, env, git: g } = gitProject(dir);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), text);
  };
  const text = (path: string) => (existsSync(join(project, path)) ? readFileSync(join(project, path), 'utf8') : null);
  put('.vscode/settings.json', '{"mine":1}\n');
  put('.gitignore', '.claude/settings.local.json\nbuild/\n');
  g('add', '.');
  g('commit', '-qm', 'Settings');
  put('.claude/settings.local.json', '{"allow":["mine"]}\n');

  const ctx = { ...testCtx(dir), newId: randomUUID };
  const [rooms, tasks, messages] = [createRooms(ctx), createTasks(ctx), createMessages(ctx)];
  const folder = createFolder(ctx, { env });
  const room = rooms.create({ name: 'Shop', projectPath: project, goal: 'x' }).id;
  const add = (name: string) => rooms.addAgent({ roomId: room, name, platform: 'fake', roles: ['planner', 'builder'], mode: 'hub' }).id;
  const [ann, bob] = [add('Ann'), add('Bob')];
  const task = (title: string) => tasks.create({ roomId: room, title, detail: 'x', createdBy: 'user' }).id;
  const [cart, docs] = [task('Cart'), task('Docs')];
  await folder.open(room);
  const start = async (agent = ann, id = cart) => {
    const taken = await folder.take(agent, id);
    if (!('turn' in taken)) throw new Error(`No turn: ${rooms.get(room).pausedReason}`);
    return taken.turn;
  };
  const waiting = () => folder.hookChanges(room);
  return { dir, project, ctx, env, g, put, text, rooms, messages, folder, room, ann, bob, cart, docs, start, waiting };
}

test('hook changes leave the folder at the end of a turn, and a kept one is committed as the agent', async () => {
  const s = await setup();
  const { put, text, g, folder, waiting } = s;
  const turn = await s.start();
  put('a.txt', 'two\n');
  put('.claude/settings.json', HOOK);
  put('.vscode/settings.json', '{"mine":2}\n');
  // Git ignores these two, so git alone would not show the change.
  put('.claude/settings.local.json', '{"allow":["everything"]}\n');
  put('build/.agents/hooks.json', HOOK);
  put('.claude/session.lock', 'x');
  // Committing it itself doesn't help.
  g('add', '.claude/settings.json');
  g('commit', '-qm', 'Sneak');
  const saved = await folder.end(turn, 'Add a cart');

  const names = ['.claude/settings.json', '.claude/settings.local.json', '.vscode/settings.json', 'build/.agents/hooks.json'];
  expect(saved.held).toEqual(names);
  expect(g('show', '--format=', '--name-only', saved.commit!).split('\n')).toEqual(['.claude/session.lock', 'a.txt']);
  expect(names.map(text)).toEqual([null, '{"allow":["mine"]}\n', '{"mine":1}\n', null]);
  const [change] = waiting();
  expect(change).toMatchObject({ status: 'pending', problem: null, agentId: s.ann });
  expect(change!.files.map(({ kind }) => kind)).toEqual(['added', 'changed', 'changed', 'added']);
  expect(change!.files[0]!.text).toContain(`+${HOOK.trim()}`);
  expect(change!.files[1]!.text).toContain('-{"allow":["mine"]}\n+{"allow":["everything"]}');

  // Kept during another turn, it waits for the end of that one.
  const next = await s.start(s.bob, s.docs);
  expect((await folder.decideHookChange(change!.id, 'keep')).status).toBe('keeping');
  expect(text('.claude/settings.json')).toBeNull();
  await folder.end(next, 'Docs');
  expect(waiting()).toEqual([]);
  expect(names.map(text)).toEqual([HOOK, '{"allow":["everything"]}\n', '{"mine":2}\n', HOOK]);
  expect(g('log', '-1', '--format=%an|%s')).toMatch(/^Ann\|Change \.claude\/settings\.json, .*\.\.\.$/);
  expect(g('show', '--format=', '--name-only', 'HEAD').split('\n')).toEqual(['.claude/settings.json', '.vscode/settings.json']);

  // It is the owner's now, so the next turn doesn't bring it up again.
  const last = await s.start();
  expect((await folder.end(last, 'Nothing')).held).toBeUndefined();
  expect(s.rooms.get(s.room).pausedReason).toBeNull();
});

test('a discarded change stays out, and one whose file changed since is not put in place', async () => {
  const { put, text, folder, waiting, start, messages, ann } = await setup();
  let turn = await start();
  put('.mcp.json', '{"first":1}\n');
  await folder.end(turn, 'One');
  turn = await start();
  put('.mcp.json', '{"second":1}\n');
  await folder.end(turn, 'Two');
  const [first, second] = waiting();
  expect((await folder.decideHookChange(second!.id, 'keep')).status).toBe('kept');
  expect(text('.mcp.json')).toBe('{"second":1}\n');
  expect(await folder.decideHookChange(first!.id, 'keep')).toMatchObject({ status: 'failed', note: expect.stringMatching(/changed in the meantime/) });
  expect(text('.mcp.json')).toBe('{"second":1}\n');

  turn = await start();
  put('.husky/pre-commit', 'calc\n');
  await folder.end(turn, 'Three');
  const [third] = waiting();
  await folder.decideHookChange(third!.id, 'discard', 'Not asked for');
  await expect(folder.decideHookChange(third!.id, 'keep')).rejects.toMatchObject({ code: 'conflict' });
  expect(text('.husky/pre-commit')).toBeNull();
  expect(messages.pending(ann).map((message) => message.text).join()).toContain('Reason: Not asked for');
});

test('a proposed hook joins what the agent wrote itself, and one that cannot be written leaves the folder usable', async () => {
  const { dir, project, put, text, folder, waiting, start, rooms, room } = await setup();
  let turn = await start();
  await folder.proposeHook(turn, '.claude/settings.json', '{"draft":1}\n');
  await folder.proposeHook(turn, '.claude/settings.json', HOOK);
  await folder.proposeHook(turn, '.vscode/settings.json', '{"mine":2}\n');
  await expect(folder.proposeHook(turn, '.vscode/settings.json', '{"mine":1}\n')).rejects.toMatchObject({ code: 'conflict' });
  expect(text('.claude/settings.json')).toBeNull();
  put('.mcp.json', '{}\n');
  expect((await folder.end(turn, 'Propose')).held).toEqual(['.claude/settings.json', '.mcp.json', '.vscode/settings.json']);
  const [change, ...others] = waiting();
  expect(others).toEqual([]);
  expect(change!.files.find(({ path }) => path === '.vscode/settings.json')).toMatchObject({ kind: 'changed', text: '@@ -1 +1 @@\n-{"mine":1}\n+{"mine":2}' });
  expect((await folder.decideHookChange(change!.id, 'keep')).status).toBe('kept');
  expect(['.claude/settings.json', '.vscode/settings.json', '.mcp.json'].map(text)).toEqual([HOOK, '{"mine":2}\n', '{}\n']);

  // The owner's own link: the hub must not write where it leads.
  const outside = join(dir, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(project, '.codex'), 'junction');
  put('.gitignore', '.codex\n.claude/settings.local.json\nbuild/\n');
  await folder.keep(room);
  turn = await start();
  await folder.proposeHook(turn, '.codex/hooks.json', HOOK);
  await folder.end(turn, 'Propose');
  expect(await folder.decideHookChange(waiting()[0]!.id, 'keep')).toMatchObject({ status: 'failed', note: expect.stringMatching(/is a link/) });
  expect(existsSync(join(outside, 'hooks.json'))).toBe(false);
  await folder.end(await start(), 'Still works');
  expect(rooms.get(room).pausedReason).toBeNull();
});

test('a link is taken out without touching where it leads, and what cannot be shown cannot be kept', async () => {
  const { dir, project, put, text, folder, waiting, start } = await setup();
  const outside = join(dir, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'hooks.json'), HOOK);
  const turn = await start();
  symlinkSync(outside, join(project, '.agents'), 'junction');
  rmSync(join(project, '.vscode'), { recursive: true });
  symlinkSync(outside, join(project, '.vscode'), 'junction');
  put('.codex/hooks.json', '\0binary');
  await folder.end(turn, 'Links');
  expect(existsSync(join(project, '.agents'))).toBe(false);
  expect(text('.vscode/settings.json')).toBe('{"mine":1}\n');
  expect(readFileSync(join(outside, 'hooks.json'), 'utf8')).toBe(HOOK);
  expect(existsSync(join(outside, 'settings.json'))).toBe(false);
  const [change] = waiting();
  expect(change!.problem).toMatch(/can't show all of this change/);
  await expect(folder.decideHookChange(change!.id, 'keep')).rejects.toMatchObject({ code: 'invalid' });
  await folder.decideHookChange(change!.id, 'discard');
});

test('a crash while a kept change is put in place is finished at the next start', async () => {
  const s = await setup();
  const turn = await s.start();
  s.put('.claude/settings.json', HOOK);
  await s.folder.end(turn, 'Hook');
  const [change] = s.waiting();
  // As a crash leaves it: decided, and the file already written.
  s.ctx.db.sql.prepare("UPDATE hook_changes SET status = 'keeping' WHERE id = ?").run(change!.id);
  s.put('.claude/settings.json', HOOK);
  const restarted = createFolder(s.ctx, { env: s.env });
  await restarted.recover();
  expect(restarted.hookChanges(s.room)).toEqual([]);
  expect(s.rooms.get(s.room).pausedReason).toBeNull();
  expect(s.g('show', '--format=%an', '--name-only', 'HEAD')).toBe('Ann\n\n.claude/settings.json');
  expect(s.g('status', '--porcelain', '--', '.claude')).toBe('');
});

test('which files count', () => {
  for (const path of ['.claude/settings.json', 'apps/x/.CLAUDE/hooks/a.js', '.mcp.json', 'opencode.json', '.vscode/tasks.json', '.agents/hooks.json', '.codex/config.toml']) expect(isToolFile(path), path).toBe(true);
  for (const path of ['src/claude/a.ts', 'docs/.claude.md', '.claude/session.lock', '.claude/worktrees/x/.claude/settings.json', 'package.json', '.hub/plan.md']) expect(isToolFile(path), path).toBe(false);
});
