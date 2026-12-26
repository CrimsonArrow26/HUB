import { expect, onTestFinished, test, vi } from 'vitest';
import { commandList, InputError, runInput } from '../src/cli/commands.ts';
import { suggest } from '../src/cli/suggest.ts';
import { createFeed } from '../src/cli/ui/feed.ts';
import { createApi, type Product, type TurnOutput } from '../src/client/api.ts';
import { currentStep, duration, nameOf, usageLines } from '../src/client/describe.ts';
import { connectRoom } from '../src/client/store.ts';
import { colourOf, layOut } from '../src/cli/ui/Rich.ts';
import { agentColour } from '../src/client/rich.ts';
import { turnBlocks } from '../src/client/turns.ts';
import { exactText, safeText } from '../src/shared/text.ts';
import type { HubEvent } from '../src/shared/types.ts';
import { testServer } from './helpers.ts';

async function setup() {
  const server = await testServer({ git: true });
  const api = createApi({ url: server.url, token: server.auth.uiToken() });
  const client = connectRoom(api, server.room);
  onTestFinished(() => client.close());
  await vi.waitFor(() => expect(client.state()?.connection).toBe('live'));
  const opened: string[] = [];
  const type = (text: string) => runInput(text, { api, state: client.state()!, now: server.ctx.now(), openLink: (link) => void opened.push(link) });
  /** Waits until the client has heard of everything stored so far. */
  const settle = async () => {
    const last = (await api.room(server.room)).seq;
    await vi.waitFor(() => expect(client.state()!.seq).toBeGreaterThanOrEqual(last));
  };
  return { ...server, api, client, type, settle, opened };
}

test('what the owner types does the work', async () => {
  const { type, settle, addAgent, room, rooms, tasks, messages, opened, client, url } = await setup();
  expect((await type('Hello')).lines).toEqual(['Nobody can answer yet. Add an agent with /add <agent>, then send this again.']);
  const bo = addAgent('bo', ['planner']);
  const rae = addAgent('rae', ['planner', 'reviewer'], room, 'light');
  await settle();
  await type('@BO, Look at this');
  expect(messages.pending(bo.id).at(-1)).toMatchObject({ from: 'user', text: 'Look at this' });

  const started = await type('/goal Add a cart\nwith a total');
  expect(started.lines!.join('\n')).toContain('changes only when you merge');
  await settle();
  expect(client.state()!.folder.isOpen).toBe(true);
  const [task] = tasks.list(room);
  expect(task).toMatchObject({ title: 'Add a cart', detail: 'Add a cart\nwith a total', assignedTo: bo.id });
  await settle();
  await type(`/assign ${task!.id.slice(0, 6)} rae`);
  expect(tasks.get(task!.id).assignedTo).toBe(rae.id);
  await type('/level rae strong');
  await type('/model rae big-model high');
  expect(rooms.agent(rae.id)).toMatchObject({ level: 'strong', model: 'big-model', effort: 'high' });
  await type('/model rae default');
  expect(rooms.agent(rae.id)).toMatchObject({ model: null });
  await type('/pause');
  expect(rooms.get(room).pausedReason).toBe('Paused by you');
  await type('/resume');
  expect(rooms.get(room).pausedReason).toBeNull();
  await settle();
  const merge = await type('/merge');
  expect(merge.lines).toEqual(['  Unfinished, needs a plan: Add a cart']);
  expect(merge.ask?.question).toContain('unfinished');
  await type('/web');
  expect(opened).toEqual([expect.stringMatching(new RegExp(`^${url}/#sign-in=[\\w-]+&room=${room}$`))]);
  expect(client.state()!.tasks).toHaveLength(1);
});

test('a stopped agent comes back with /add, and a removed one frees its name', async () => {
  const { type, settle, api, room, rooms, client, messages } = await setup();
  const names = () => rooms.agents(room).map(({ name, status, isRemoved }) => `${name} ${status}${isRemoved ? ' removed' : ''}`);
  const product = { id: 'claude', name: 'Claude', isStarted: true, isInstalled: true, models: [], control: { labelText: 'Hub-controlled', needsConfirmation: false } };
  vi.spyOn(api, 'products').mockResolvedValue({ products: [product], problems: [] } as never);
  await type('/add claude');
  await settle();
  await type('/stop claude');
  await settle();
  expect((await type('/add claude')).lines![0]).toContain('claude is back');
  await settle();
  expect(names()).toEqual(['claude idle']);

  const { id } = client.state()!.agents[0]!;
  messages.send({ roomId: room, from: id, to: 'user', text: 'Done' });
  const { ask } = await type('/remove claude');
  expect(names()).toEqual(['claude idle']);
  await ask!.yes();
  await settle();
  await expect(type('/resume claude')).rejects.toThrow('no agent called "claude"');
  await expect(api.resumeAgent(id)).rejects.toThrow('was removed');
  expect(suggest('/resume ', client.state()!).options).toEqual([]);
  expect((await type('/add claude')).lines![0]).toContain('Added claude:');
  await settle();
  expect(names()).toEqual(['claude stopped removed', 'claude idle']);
  // What the first one wrote keeps its name, and messages to everyone go only to the second.
  expect(nameOf(client.state()!, id)).toBe('claude');
  messages.send({ roomId: room, from: 'user', to: 'all', text: 'Hello' });
  expect(messages.pending(id)).toEqual([]);
  expect((await type('/agents')).blocks![0]).toMatchObject({ rows: [expect.anything()] });
});

test('a window opened during a turn knows since when an agent works, and what it does', async () => {
  const { ctx, api, room, addAgent, rooms, settle, client } = await setup();
  const { id } = addAgent('bo', ['builder']);
  const started = ctx.now();
  ctx.db.sql.prepare("INSERT INTO turns (id, room_id, agent_id, status, started_at) VALUES ('t', ?, ?, 'running', ?)").run(room, id, started);
  rooms.setAgentStatus(id, 'working');
  ctx.events.append(room, 'turn.output', { turnId: 't', agentId: id, kind: 'tool', text: 'Read app.ts' });
  await settle();
  const opened = await api.room(room);
  for (const state of [client.state()!, opened]) {
    expect(state.workingSince).toEqual({ [id]: expect.any(Number) });
    expect(currentStep(state, id)).toBe('Read app.ts');
  }
  expect(opened.workingSince[id]).toBe(started);
  rooms.setAgentStatus(id, 'idle');
  await settle();
  expect(client.state()!.workingSince).toEqual({});
  expect(currentStep(client.state()!, id)).toBeNull();
});

test('asking for the limits again and again asks the product once', async () => {
  const usage = vi.fn(async () => ({ limits: [] }));
  const server = await testServer({ adapters: new Map([['fake', { usage }]]) as never });
  server.addAgent('bo', ['builder']);
  const refresh = () => server.api('POST', '/api/usage/refresh');
  await Promise.all([refresh(), refresh(), refresh()]);
  await vi.waitFor(() => expect(usage).toHaveBeenCalledTimes(1));
  await refresh();
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(usage).toHaveBeenCalledTimes(1);
});

test('what cannot be done says why and changes nothing', async () => {
  const { type, addAgent, settle, room, messages, tasks } = await setup();
  const { id } = addAgent('bo', ['builder']);
  await settle();
  const cases: [string, RegExp][] = [
    ['/bogus', /no command "\/bogus"/], ['/constructor', /no command/], ['@nobody hi', /no agent called "nobody"/], ['@bo', /Write the message/],
    ['/level bo huge', /Choose a level/], ['/run', /Give the command's id/], ['/reopen zzz', /no task "zzz"/], ['/deny no', /Nothing is waiting/],
    ['/notes secrets', /Choose one of/], ['/add nothing-like-it', /can't start/], ['/stop', /Name an agent/], ['/connect', /Name the session/],
  ];
  for (const [typed, message] of cases) {
    const error = await type(typed).then(() => null, (thrown: unknown) => thrown);
    expect(error, typed).toBeInstanceOf(InputError);
    expect((error as Error).message, typed).toMatch(message);
  }
  expect(messages.pending(id)).toEqual([]);
  expect(tasks.list(room)).toEqual([]);
});

test('the list narrows with each letter, then offers what the command needs', async () => {
  const { client, addAgent, settle, tasks, room } = await setup();
  addAgent('bo', ['builder']);
  const { id } = tasks.create({ roomId: room, title: 'Add a cart', detail: 'x', createdBy: 'user' });
  await settle();
  const products = [
    { id: 'codex', name: 'Codex', isStarted: true, isInstalled: false }, { id: 'claude', name: 'Claude', isStarted: true, isInstalled: true, control: { labelText: 'Hub-controlled' } },
  ] as Product[];
  const of = (typed: string) => suggest(typed, client.state()!, products);
  const texts = (typed: string) => of(typed).options.map(({ text }) => text);
  expect(texts('/')).toHaveLength(commandList().length);
  const cases: Record<string, string[]> = {
    '/go': ['/goal '], '/RE': ['/resume ', '/remove ', '/reopen '], '/task': ['/task ', '/tasks'], '/limits': ['/usage'], '/zzz': [],
    '@': ['@bo ', '@all '], '@B': ['@bo '], '@x': [], 'hello': [], '@bo hi': [], '/goal add': [], '/goal a\n/b': [], '/zzz ': [],
    '/stop ': ['/stop bo '], '/level bo s': ['/level bo standard ', '/level bo strong '], '/level bo strong ': [], '/model bo ': ['/model bo auto ', '/model bo default '],
    '/notes l': ['/notes local '], '/assign ': [`/assign ${id.slice(0, 6)} `], '/reopen ': [], '/add ': ['/add claude ', '/add codex '], '/add claude ': [],
  };
  for (const [typed, expected] of Object.entries(cases)) expect(texts(typed), typed).toEqual(expected);
  // Enter runs what was named and is complete. Something found by its description is only filled in.
  expect(of('/ta').options.map(({ runs }) => runs)).toEqual([false, true]);
  expect(of('/limits').options[0]!.runs).toBe(false);
  // An agent is optional here, so Enter pauses the room unless one is chosen.
  expect([of('/pause ').first, of('/pause b').first, of('/stop ').first]).toEqual([-1, 0, 0]);
  expect(of('/goal ').usage).toContain('/goal <text>');
});

test('a client that lost the connection goes on without missing or repeating anything', async () => {
  const { client, app, api, room, settle } = await setup();
  const seen: number[] = [];
  client.onEvent(({ seq }) => void seen.push(seq));
  await api.send(room, 'all', 'one');
  await settle();
  for (const socket of app.websocketServer.clients) socket.terminate();
  await vi.waitFor(() => expect(client.state()!.connection).toBe('lost'));
  await api.send(room, 'all', 'two');
  await vi.waitFor(() => expect(client.state()!.connection).toBe('live'));
  await api.send(room, 'all', 'three');
  await settle();
  expect(client.state()!.messages.map(({ text }) => text)).toEqual(['one', 'two', 'three']);
  expect(seen).toEqual([...new Set(seen)].sort((a, b) => a - b));
});

test('the feed shows each step once and leaves out what the hub tells one agent', async () => {
  const { client, addAgent, settle, tasks, room, api } = await setup();
  const feed = createFeed(client.state()!);
  const shown: string[] = [];
  client.onEvent((event: HubEvent) => {
    const item = feed.add(client.state()!, event);
    if (item) shown.push(`${item.who}: ${item.text}`);
  });
  const bo = { ...addAgent('bo', ['planner', 'builder']), name: 'bo' };
  const { task } = await api.addTask(room, { title: 'Cart', detail: 'x' });
  const { lease } = tasks.claim(bo.id, task.id);
  await api.send(room, bo.name, 'Working?\x1b[2J');
  tasks.block(bo.id, task.id, lease, 'Which cart?');
  await settle();
  const about = shown.filter((line) => line.startsWith('Task'));
  expect(shown[0]).toBe('bo: Joined as planner, builder');
  expect(about.filter((line) => line.includes('Planning'))).toHaveLength(1);
  expect(about.at(-1)).toMatch(/Cart: Blocked.*Which cart\?/);
  expect(shown.join()).not.toContain('\x1b');
});

test('a turn is one entry with the agent\'s account, and /logs has the rest', async () => {
  const { client, addAgent, settle, room, ctx, messages, type } = await setup();
  const bo = addAgent('bo', ['builder']);
  await settle();
  const feed = createFeed(client.state()!);
  const run = (id: string, more: object) => ({ run: { id, roomId: room, agentId: bo.id, command: `run ${id}`, background: false, status: 'running', exitCode: null, createdAt: ctx.now(), ...more } });
  const play = async (turnId: string, more: () => void = () => {}) => {
    const shown: string[] = [];
    const stop = client.onEvent((event: HubEvent) => {
      const item = feed.add(client.state()!, event);
      if (item) shown.push(item.blocks ? layOut(item.blocks, 200).map((line) => line.map(({ text }) => text).join('')).join('|') : item.text);
    });
    const turn = { id: turnId, roomId: room, agentId: bo.id, status: 'running', startedAt: ctx.now(), endedAt: null as number | null };
    ctx.events.append(room, 'turn.updated', { turn });
    const output = (kind: string, text: string) => ctx.events.append(room, 'turn.output', { turnId, agentId: bo.id, kind, text });
    output('tool', 'Model: small');
    output('text', 'Let me look.');
    output('tool', 'Edit README.md');
    more();
    output('text', 'I changed **');
    output('text', 'one line**.');
    ctx.events.append(room, 'turn.updated', { turn: { ...turn, status: 'ok', endedAt: ctx.now() + 63_000 } });
    await settle();
    stop();
    return shown;
  };
  expect(await play('one', () => {
    for (const [id, exitCode] of [['aaaaaa1', 0], ['bbbbbb2', 1]] as const) {
      ctx.events.append(room, 'run.created', run(id, {}));
      ctx.events.append(room, 'run.updated', run(id, { status: 'exited', exitCode }));
    }
  })).toEqual(['I changed one line.||Worked 1:03: 1 step, 2 commands, 1 failed. /logs bo shows them']);
  const logs = JSON.stringify((await type('/logs')).blocks);
  for (const part of ['Edit README.md', 'run aaaaaa1', 'Exited with code 1']) expect(logs).toContain(part);

  // Nothing twice: this time it wrote to the owner itself.
  ctx.clock.now += 100_000;
  const tell = (text: string) => void messages.send({ roomId: room, from: bo.id, to: 'user', text });
  expect(await play('two', () => {
    tell('Done.');
    ctx.events.append(room, 'turn.output', { turnId: 'two', agentId: bo.id, kind: 'tool', text: 'hub_send_message user' });
  })).toEqual(['Done.']);
  // A message at the start doesn't replace the account.
  ctx.clock.now += 100_000;
  expect(await play('three', () => tell('Starting.'))).toEqual(['Starting.', expect.stringContaining('I changed one line.')]);
});

test('what you type stands out, and Antigravity is cyan', async () => {
  const { client, api, room, settle } = await setup();
  await api.send(room, 'all', 'Hello');
  await settle();
  expect(createFeed(client.state()!).start()).toMatchObject([{ who: 'You', isYours: true }]);
  const agents = [{ id: 'a', platform: 'claude' }, { id: 'b', platform: 'antigravity' }, { id: 'c', platform: 'codex' }];
  expect(agents.map(({ id }) => colourOf({ agent: agentColour(agents, id) }))).toEqual(['#1e71e6', '#00b7c7', '#9552e1']);
});

test('panes show the latest turn, joining pieces of one text', () => {
  const piece = (turnId: number, kind: TurnOutput['kind'], text: string, agentId = 'bo') => ({ agentId, turnId, kind, text }) as unknown as TurnOutput;
  const output = [piece(1, 'text', 'old'), piece(2, 'text', 'Hel'), piece(2, 'text', 'lo'), piece(3, 'text', 'other', 'rae'), piece(2, 'tool', 'read a.txt'), piece(2, 'text', 'Done\x1b[31m')];
  const rows = layOut(turnBlocks(output, 'bo'), 40).map((line) => line.map(({ text }) => text).join(''));
  expect(rows).toEqual(['Hello', '', '> read a.txt', '', 'Done']);
  expect(turnBlocks(output, 'nobody')).toEqual([]);
});

test('text that hides or disguises something is shown for what it is', () => {
  expect(exactText('del a\u202etxt.b\u200b\u00a0x\r')).toBe('del a\\u{202e}txt.b\\u{200b}\\u{a0}x\\u{d}');
  expect(exactText('npm test\nnpm run build')).toBe('npm test\nnpm run build');
  expect(safeText('a\x1b]0;title\x07b\tc\u200b')).toBe('ab    c');
});

test('times and limits read plainly', () => {
  const minute = 60_000;
  const cases: [number, string][] = [[-5, '0 min'], [59 * minute, '59 min'], [60 * minute, '1 h'], [61 * minute, '1 h 1 min'], [49 * 60 * minute, '2 d 1 h']];
  for (const [ms, text] of cases) expect(duration(ms)).toBe(text);
  const limit = { label: '5 hours', usedPercent: 40.4, resetsAt: 60 * minute, reportedAt: 0 };
  const usage = { agentId: 'bo', limits: [limit, { ...limit, resetsAt: 1 }, { ...limit, resetsAt: null }] } as unknown as Parameters<typeof usageLines>[0];
  expect(usageLines(usage, 30 * minute)).toEqual([
    '5 hours: 40% used, resets in 30 min (reported 30 min ago)', '5 hours: 40% used, reset due (reported 30 min ago)', '5 hours: 40% used (reported 30 min ago)',
  ]);
  expect(usageLines(undefined, 0)).toEqual(['Limits: Not reported']);
});
