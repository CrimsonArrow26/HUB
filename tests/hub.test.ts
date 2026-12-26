import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, onTestFinished, test, vi } from 'vitest';
import { fakeAdapter, type FakeScript } from '../src/server/adapters/fake.ts';
import type { TurnInput } from '../src/server/adapters/types.ts';
import { startHub } from '../src/server/main.ts';
import { gitProject, tempDir } from './helpers.ts';

/** Everything connected: the real hub, a real git project, real commands and real MCP calls. Only the models are missing. */

const WAIT = { timeout: 30_000, interval: 50 };
const packageJson = JSON.stringify({ name: 'shop', scripts: { test: 'node check.js', deploy: 'node deploy.js' } });
const files = {
  'package.json': packageJson,
  'check.js': "if (!require('fs').readFileSync('cart.txt', 'utf8').includes('total')) process.exit(1); console.log('cart works');\n",
  'deploy.js': "require('fs').writeFileSync('deployed.txt', 'yes'); console.log('deployed');\n",
};

/** Lets a script act as the agent whose turn it is. */
async function asAgent<T>(input: TurnInput, act: (call: (name: string, args?: object) => Promise<any>, room: any) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'fake', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${input.hubUrl}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${input.token}` } },
  }));
  try {
    const call = async (name: string, args: object = {}) => {
      const result = await client.callTool({ name, arguments: { ...args } }, undefined, { timeout: 60_000 });
      const { text } = (result.content as Array<{ text: string }>)[0]!;
      if (result.isError) throw new Error(`${name}: ${text}`);
      return JSON.parse(text);
    };
    return await act(call, await call('hub_get_room'));
  } finally {
    await client.close();
  }
}

async function start(script: FakeScript) {
  const dir = tempDir();
  const { project, env, git } = gitProject(dir, files);
  const dataDir = join(dir, 'data');
  const adapter = fakeAdapter(script);
  const open = () => startHub({ port: 0, dataDir }, { adapters: new Map([['fake', adapter]]), env });
  let hub = await open();
  onTestFinished(() => hub.close());
  const token = readFileSync(join(dataDir, 'ui-token'), 'utf8').trim();
  async function api(method: string, path: string, body?: unknown) {
    const response = await fetch(hub.url + path, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { 'content-type': 'application/json' }) },
    });
    const data = (await response.json()) as any;
    if (!response.ok) throw new Error(`${path}: ${data.message}`);
    return data;
  }
  const { room } = await api('POST', '/api/rooms', { name: 'Shop', projectPath: project, goal: 'Add a cart' });
  const path = `/api/rooms/${room.id}`;
  for (const [name, roles] of [['pat', ['planner']], ['bo', ['builder']], ['rae', ['reviewer', 'tester']]] as const) {
    const { token } = await api('POST', `${path}/agents`, { name, roles, platform: 'fake', mode: 'hub', level: 'strong' });
    expect(token).toBeNull();
  }
  const look = () => api('GET', path);
  const restart = async () => {
    await hub.close();
    hub = await open();
  };
  return { project, git, adapter, api, path, look, restart };
}

/** Does the right thing for whatever task the agent holds. */
const worker = (build: (input: TurnInput, call: (name: string, args?: object) => Promise<any>, task: any) => Promise<object | void>): FakeScript =>
  (input) => asAgent(input, async (call, { yourTask: task }) => {
    if (!task) return {};
    const { id: taskId, lease, status } = task;
    if (status === 'planning') await call('hub_submit_plan', { taskId, lease, plan: 'Write cart.txt', size: 'standard' });
    if (status === 'in_progress') return (await build(input, call, task)) ?? {};
    if (status === 'review') {
      expect(input.access).toBe('read');
      expect((await call('hub_read_diff', { taskId })).diff).toContain('+total');
      expect((await call('hub_read_file', { path: 'cart.txt' })).text).toContain('total');
      await call('hub_finish_check', { taskId, lease, verdict: 'pass', notes: 'Good' });
    }
    if (status === 'testing') {
      const run = await call('hub_run_command', { command: 'npm test' });
      expect(run).toMatchObject({ exitCode: 0, output: expect.stringContaining('cart works') });
      await call('hub_finish_check', { taskId, lease, verdict: 'pass', notes: 'Tests pass' });
    }
    return {};
  });

test('agents the hub starts take a task from plan to merge', { timeout: 90_000 }, async () => {
  const denied: unknown[] = [];
  const s = await start(worker(async (input, call, { id: taskId, lease }) => {
    expect(input.access).toBe('write');
    writeFileSync(join(input.cwd, 'cart.txt'), 'total\n');
    await call('hub_add_note', { file: 'decisions', title: 'Plain text', text: 'Easy to read' });
    denied.push(await call('hub_run_command', { command: 'npm run deploy' }));
    denied.push(await call('hub_run_command', { command: 'npm run deploy' }));
    await call('hub_submit_work', { taskId, lease, summary: 'Add the cart' });
  }));
  const { task } = await s.api('POST', `${s.path}/tasks`, { title: 'Cart', detail: 'Add a cart' });
  // Nothing starts before the owner says so.
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(s.adapter.turns).toHaveLength(0);
  await s.api('POST', `${s.path}/start`);

  const waiting = () => vi.waitFor(async () => {
    const [approval] = (await s.look()).approvals;
    expect(approval).toMatchObject({ command: 'npm run deploy' });
    return approval;
  }, WAIT);
  const first = await waiting();
  await s.api('POST', `/api/approvals/${first.id}`, { decision: 'deny', reason: 'Not yet' });
  const second = await vi.waitFor(async () => {
    const approval = await waiting();
    expect(approval.id).not.toBe(first.id);
    return approval;
  }, WAIT);
  expect(existsSync(join(s.project, 'deployed.txt'))).toBe(false);
  await s.api('POST', `/api/approvals/${second.id}`, { decision: 'approve' });

  await vi.waitFor(async () => expect((await s.look()).tasks[0].status).toBe('done'), WAIT);
  expect(denied).toMatchObject([{ status: 'denied' }, { status: 'exited', exitCode: 0, output: expect.stringContaining('deployed') }]);
  const { runs, folder, room, agents } = await vi.waitFor(async () => {
    const now = await s.look();
    expect(now.agents.map((agent: any) => agent.status)).toEqual(['idle', 'idle', 'idle']);
    return now;
  }, WAIT);
  expect(agents).toHaveLength(3);
  expect(room.pausedReason).toBeNull();
  expect(folder).toMatchObject({ isOpen: true, holder: null, waiting: [] });
  expect(runs.filter((run: any) => run.command === 'npm test')).toMatchObject([{ exitCode: 0 }]);
  const diff = await s.api('GET', `/api/tasks/${task.id}/diff`);
  expect(diff.commits).toMatchObject([{ summary: 'Add the cart' }]);
  expect(diff.text).toContain('+total');
  expect(diff.text).not.toContain('.hub/');
  // Two agents took one turn each to plan and build, and one to review and test: nobody was started for nothing.
  expect(s.adapter.turns).toHaveLength(4);

  expect(s.git('log', '-1', '--format=%an', 'hub/shop', '--', 'cart.txt')).toMatch(/^bo/);
  expect(s.git('ls-tree', '--name-only', 'main')).not.toContain('cart.txt');
  expect(readFileSync(join(s.project, '.hub', 'decisions.md'), 'utf8')).toMatch(/bo[\s\S]*Easy to read/);
  expect(await s.api('POST', `${s.path}/merge`)).toMatchObject({ ok: true });
  expect(s.git('ls-tree', '--name-only', 'main')).toContain('cart.txt');
});

test('work goes on after the hub is closed in the middle of a build', { timeout: 90_000 }, async () => {
  let builds = 0;
  const s = await start(worker(async (input, call, { id: taskId, lease }) => {
    if (++builds === 1) {
      writeFileSync(join(input.cwd, 'cart.txt'), 'half\n');
      return { hold: true };
    }
    // What the first turn left is still there.
    expect(readFileSync(join(input.cwd, 'cart.txt'), 'utf8')).toBe('half\n');
    writeFileSync(join(input.cwd, 'cart.txt'), 'total\n');
    await call('hub_submit_work', { taskId, lease, summary: 'Finish the cart' });
  }));
  await s.api('POST', `${s.path}/tasks`, { title: 'Cart', detail: 'Add a cart' });
  await s.api('POST', `${s.path}/start`);
  await vi.waitFor(() => expect(builds).toBe(1), WAIT);
  await vi.waitFor(async () => expect((await s.look()).folder.holder).not.toBeNull(), WAIT);
  await s.restart();
  await vi.waitFor(async () => expect((await s.look()).tasks[0].status).toBe('done'), WAIT);
  expect(builds).toBe(2);
  expect(s.git('log', '--format=%s', 'main..hub/shop').split('\n')).toEqual(['Finish the cart']);
});
