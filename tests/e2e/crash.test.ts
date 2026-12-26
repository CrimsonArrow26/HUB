import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, onTestFinished, test, vi } from 'vitest';
import { gitProject, tempDir } from '../helpers.ts';

const KILLS = 20;
const WAIT = { timeout: 30_000, interval: 20 };
const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

test('a hub killed 20 times loses no message, gives no task twice and runs no command twice', { timeout: 300_000 }, async () => {
  const dir = tempDir();
  const marks = join(dir, 'marks.txt');
  const tracePath = join(dir, 'trace.jsonl');
  const dataDir = join(dir, 'data');
  // Slow enough to be killed between its start and its end.
  const markJs = `require('fs').appendFileSync(${JSON.stringify(marks)}, process.argv[2] + '\\n'); setTimeout(() => {}, 300);\n`;
  const { project, env, git } = gitProject(dir, { 'mark.js': markJs });
  const lines = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : []);
  const trace = () => lines(tracePath).map((line) => JSON.parse(line));

  let hub: ChildProcess | undefined;
  let url = '';
  let key = '';
  let errors = '';
  const kill = async () => {
    if (!hub || hub.exitCode !== null || hub.signalCode !== null) return;
    const gone = new Promise((done) => hub!.once('exit', done));
    hub.kill('SIGKILL');
    await gone;
  };
  onTestFinished(kill);
  async function open() {
    const before = trace().length;
    hub = spawn(process.execPath, [join(import.meta.dirname, '..', 'fixtures', 'crash-hub.ts'), dataDir, tracePath], { env, windowsHide: true });
    hub.stderr!.on('data', (text) => (errors += text));
    const started = await vi.waitFor(() => {
      const entry = trace().slice(before).find(({ what }) => what === 'hub');
      if (!entry) throw new Error(`The hub did not start. ${errors}`);
      return entry;
    }, WAIT);
    ({ url, key } = started);
    return before;
  }
  async function api(method: string, path: string, body?: unknown) {
    const response = await fetch(url + path, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined && { 'content-type': 'application/json' }) },
    });
    const data = (await response.json()) as any;
    if (!response.ok) throw new Error(`${path}: ${data.message}`);
    return data;
  }

  await open();
  const { room } = await api('POST', '/api/rooms', { name: 'Shop', projectPath: project, goal: 'Add files' });
  const path = `/api/rooms/${room.id}`;
  const agents: any[] = [];
  for (const [name, roles] of [['pat', ['planner']], ['bo', ['builder']], ['rae', ['reviewer', 'tester']]] as const) {
    agents.push((await api('POST', `${path}/agents`, { name, roles, platform: 'fake', mode: 'hub', level: 'strong' })).agent);
  }
  await api('POST', `${path}/start`);
  await kill();
  // Far more turns than the usual limit for one goal.
  const db = new DatabaseSync(join(dataDir, 'hub.db'));
  db.exec('UPDATE rooms SET turn_limit = 100000, message_limit = 100000');
  db.close();

  /** Approves whatever waits, as an owner who says yes to everything. */
  const approve = async () => {
    for (const { id } of (await api('GET', path)).approvals) await api('POST', `/api/approvals/${id}`, { decision: 'approve' }).catch(() => {});
  };
  const moments = ['start', 'turn', 'work', 'command', 'mark', 'submitted'];
  const sent: string[] = [];
  const reached: Record<string, number> = {};
  let titles = 0;
  for (let i = 0; i < KILLS; i++) {
    const before = await open();
    // Only those of the hub killed last: Windows soon gives older numbers to other programs.
    const old = trace().slice(0, before);
    const last = old.slice(old.findLastIndex(({ what }) => what === 'hub')).filter(({ what }) => what === 'turn');
    await vi.waitFor(() => expect(last.filter(({ pid }) => isAlive(pid))).toEqual([]), WAIT);
    const text = `note-${i}-end`;
    await api('POST', `${path}/messages`, { to: agents[i % 3].name, text });
    sent.push(text);
    if ((await api('GET', path)).tasks.filter(({ status }: any) => status !== 'done').length < 2) await api('POST', `${path}/tasks`, { title: `file${titles++}`, detail: 'Add it' });

    const moment = moments[i % moments.length]!;
    const marksBefore = lines(marks).length;
    const until = Date.now() + 8000;
    const isReached = () => moment === 'start' || (moment === 'mark' ? lines(marks).length > marksBefore : trace().slice(before).some(({ what }) => what === moment));
    while (!isReached() && Date.now() < until) {
      await approve();
      await sleep(10);
    }
    if (isReached()) reached[moment] = (reached[moment] ?? 0) + 1;
    // A different moment each time, up to a third of a second on.
    await sleep((i * 37) % 330);
    await kill();
  }

  await open();
  await vi.waitFor(async () => {
    await approve();
    const { tasks, agents: now, folder, room: { pausedReason } } = await api('GET', path);
    expect(pausedReason).toBeNull();
    expect(tasks.map(({ status }: any) => status)).toEqual(tasks.map(() => 'done'));
    expect(now.map(({ status }: any) => status)).toEqual(['idle', 'idle', 'idle']);
    expect(folder.holder).toBeNull();
  }, { timeout: 90_000, interval: 100 });
  process.stdout.write(`Killed at: ${JSON.stringify(reached)}. ${titles} tasks, ${trace().filter(({ what }) => what === 'turn').length} turns, ${lines(marks).length} commands.\n`);

  // Every kind of moment was really reached at least once.
  expect(Object.keys(reached).sort()).toEqual([...moments].sort());
  // Messages: each one reached the prompt of a turn.
  const prompts = trace().filter(({ what }) => what === 'turn').map(({ prompt }) => prompt).join('\n');
  expect(sent.filter((text) => !prompts.includes(text))).toEqual([]);
  // Commands: each ran at most once, although it was approved just before some of the kills.
  const ran = lines(marks);
  expect(new Set(ran).size).toBe(ran.length);
  // Tasks: a lease number belongs to one agent and stage, work was accepted once, and each task became exactly one commit.
  const work = trace().filter(({ what }) => what === 'work');
  const holders = new Map<string, string>();
  for (const { taskId, lease, status } of work) {
    const claim = `${taskId} ${lease}`;
    expect(holders.get(claim) ?? status).toBe(status);
    holders.set(claim, status);
  }
  const accepted = trace().filter(({ what }) => what === 'submitted').map(({ taskId }) => taskId);
  expect(new Set(accepted).size).toBe(accepted.length);
  const { tasks } = await api('GET', path);
  expect(tasks).toHaveLength(titles);
  const subjects = git('log', '--format=%s', 'main..hub/shop').split('\n').filter((subject) => subject.startsWith('Add file'));
  expect(subjects.toSorted()).toEqual(Array.from({ length: titles }, (_, i) => `Add file${i}`).toSorted());
  for (let i = 0; i < titles; i++) expect(git('show', `hub/shop:file${i}.txt`)).toBe(`file${i}`);
});
