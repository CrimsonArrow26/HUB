import { expect, onTestFinished, test, vi } from 'vitest';
import { complete, InputError, runInput } from '../src/cli/commands.ts';
import { createFeed } from '../src/cli/ui/feed.ts';
import { createApi, type TurnOutput } from '../src/client/api.ts';
import { duration, usageLines } from '../src/client/describe.ts';
import { connectRoom } from '../src/client/store.ts';
import { turnLines } from '../src/client/turns.ts';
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
  expect((await type('Hello')).lines).toEqual(['No agent reads this yet. Add one with /add <agent>.']);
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

test('Tab completes only what is certain', async () => {
  const { client, addAgent, settle } = await setup();
  addAgent('bo', ['builder']);
  await settle();
  const cases = { '/go': '/goal ', '/re': '/re', '@b': '@bo ', '@B': '@bo ', '@x': '@x', 'hello': 'hello' };
  for (const [typed, completed] of Object.entries(cases)) expect(complete(typed, client.state()!), typed).toBe(completed);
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

test('panes show the latest turn, joining pieces of one text', () => {
  const piece = (turnId: number, kind: TurnOutput['kind'], text: string, agentId = 'bo') => ({ agentId, turnId, kind, text }) as unknown as TurnOutput;
  const output = [piece(1, 'text', 'old'), piece(2, 'text', 'Hel'), piece(2, 'text', 'lo'), piece(3, 'text', 'other', 'rae'), piece(2, 'tool', 'read a.txt'), piece(2, 'text', 'Done\x1b[31m')];
  expect(turnLines(output, 'bo')).toEqual(['Hello', '> read a.txt', 'Done']);
  expect(turnLines(output, 'nobody')).toEqual([]);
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
