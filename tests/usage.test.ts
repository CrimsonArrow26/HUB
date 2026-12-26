import { expect, onTestFinished, test, vi } from 'vitest';
import { fakeAdapter } from '../src/server/adapters/fake.ts';
import type { AgentAdapter } from '../src/server/adapters/types.ts';
import { createRooms } from '../src/server/rooms.ts';
import { createTasks } from '../src/server/tasks.ts';
import { createUsage } from '../src/server/usage.ts';
import type { AgentMode, EventType, Message } from '../src/shared/types.ts';
import { codeOf, tempProject, testCtx } from './helpers.ts';

const HOUR = 60 * 60 * 1000;
const FIVE_HOURS = '5 hours';

function setup(adapters?: ReadonlyMap<string, AgentAdapter>) {
  const ctx = testCtx();
  const rooms = createRooms(ctx);
  const tasks = createTasks(ctx);
  const usage = createUsage(ctx, adapters);
  const room = rooms.create({ name: 'Shop', projectPath: tempProject(), goal: '' }).id;
  const addAgent = (name: string, platform = 'claude', mode: AgentMode = 'hub', roomId = room) =>
    rooms.addAgent({ roomId, name, platform, roles: ['planner', 'builder'], mode, level: 'strong' }).id;
  const start = ctx.clock.now;
  /** Reports one Claude limit. */
  const report = (usedPercent: number, resetsAt: number | null = start + 5 * HOUR, label = FIVE_HOURS) =>
    usage.record('claude', { limits: [{ label, usedPercent, resetsAt }] });
  const events = (type: EventType, roomId = room) => ctx.events.after(roomId, 0, 1000).filter((event) => event.type === type);
  /** Messages to the owner. */
  const told = (roomId = room) =>
    events('message.created', roomId).map(({ data }) => data.message as Message).filter(({ to }) => to === 'user').map(({ text }) => text);
  const limitsOf = (agentId: string) => usage.list(room).find((entry) => entry.agentId === agentId)?.limits;
  return { ctx, rooms, tasks, usage, room, addAgent, start, report, events, told, limitsOf };
}

const noSession = { contextUsed: null, contextSize: null, cost: null };

test('agents of one product share a figure', () => {
  const { usage, room, addAgent, start, report, events } = setup();
  const [big, small, other] = [addAgent('claude-1'), addAgent('claude-2', 'claude', 'joined'), addAgent('codex-1', 'codex')];
  report(40.5);
  const limits = [{ label: FIVE_HOURS, usedPercent: 40.5, resetsAt: start + 5 * HOUR, reportedAt: start }];
  const expected = [
    { agentId: big, platform: 'claude', limits, ...noSession },
    { agentId: small, platform: 'claude', limits, ...noSession },
    { agentId: other, platform: 'codex', limits: null, ...noSession },
  ];
  expect(usage.list(room)).toEqual(expected);
  expect(events('usage.updated').map(({ data }) => data)).toEqual([{ usage: expected }]);
  expect(codeOf(() => usage.list('missing'))).toBe('not_found');
});

test('agent without data shows as not reported, never as zero', () => {
  const { usage, addAgent, limitsOf, events } = setup();
  const agent = addAgent('a', 'acp');
  usage.record('acp', { limits: [] });
  usage.record('acp', { limits: [{ label: 'x', usedPercent: NaN, resetsAt: null }] });
  expect(limitsOf(agent)).toBeNull();
  expect(usage.availability(agent)).toEqual({ available: true });
  expect(events('usage.updated')).toEqual([]);

  // A real zero is a figure. Odd values are cleaned.
  usage.record('acp', {
    limits: [
      { label: ' two\nlines\u001b ', usedPercent: -5, resetsAt: Infinity },
      { label: '', usedPercent: 0, resetsAt: 9e12 + 0.5 },
      { label: 'Same', usedPercent: 250, resetsAt: null },
      { label: 'Same', usedPercent: 20, resetsAt: null },
      { label: 'x'.repeat(500), usedPercent: 1, resetsAt: null },
    ],
  });
  expect(limitsOf(agent)).toMatchObject([
    { label: 'two lines', usedPercent: 0, resetsAt: null }, { label: 'Limit', usedPercent: 0, resetsAt: 9e12 + 1 },
    { label: 'Same', usedPercent: 100 }, { label: 'x'.repeat(100) },
  ]);
});

test('new reading replaces the old one, even when it is lower, and only changes are announced', () => {
  const { ctx, addAgent, report, limitsOf, events, start } = setup();
  const agent = addAgent('a');
  report(60);
  report(10, start + 100 * HOUR, '7 days');
  ctx.clock.now += 1000;
  report(60);
  expect(events('usage.updated')).toHaveLength(2);
  // Reported again just now, unlike the weekly figure, which keeps its age.
  expect(limitsOf(agent)).toMatchObject([
    { label: FIVE_HOURS, usedPercent: 60, reportedAt: start + 1000 }, { label: '7 days', usedPercent: 10, reportedAt: start },
  ]);
  report(20);
  expect(limitsOf(agent)).toMatchObject([{ usedPercent: 20 }, { usedPercent: 10 }]);
  expect(events('usage.updated')).toHaveLength(3);
});

test('90% warns once per window', () => {
  const { ctx, rooms, usage, room, addAgent, report, told, start } = setup();
  // Nobody is there to hear this one, so it doesn't count.
  report(95);
  addAgent('a');
  addAgent('b');
  addAgent('c', 'codex');
  const second = rooms.create({ name: 'Blog', projectPath: 'C:\\missing', goal: '' }).id;
  addAgent('d', 'claude', 'joined', second);
  report(89.9);
  expect(told()).toEqual([]);
  for (const used of [90, 95, 40]) report(used);
  // The same window, reported with a slightly different time.
  report(99.9, start + 5 * HOUR + 60_000);
  expect(told()).toEqual([
    expect.stringMatching(/^90% of the "5 hours" usage limit is used\. Agents on this account: a, b\. It resets at \d{4}-\d\d-\d\d \d\d:\d\d\.$/),
  ]);
  expect(told(second)).toEqual([expect.stringContaining('account: d.')]);

  report(92, start + 100 * HOUR, '7 days');
  expect(told(), 'another limit').toHaveLength(2);
  ctx.clock.now = start + 6 * HOUR;
  report(91, start + 10 * HOUR);
  expect(told(), 'next window').toHaveLength(3);
  report(93, start + 15 * HOUR);
  expect(told(), 'window reset early').toHaveLength(4);
  report(93, start + 100 * HOUR, '7 days');
  expect(told(), 'same week').toHaveLength(4);
  // Without reset times, only a drop shows that a new window began.
  for (const used of [95, 96, 50, 97]) report(used, null, 'Credits');
  expect(told().slice(4)).toEqual([expect.stringMatching(/^95%.*not reported/), expect.stringMatching(/^97%/)]);
  // A limit of one model warns but doesn't stop the whole account.
  report(100, start + 50 * HOUR, '7 days, Opus');
  expect(told().at(-1)).toMatch(/^100% of the "7 days, Opus".*It resets at/);
  for (const { id } of rooms.agents(room)) expect(usage.availability(id)).toEqual({ available: true });
});

test('agent at its limit pauses until the reset time, and its task is freed', () => {
  const { ctx, rooms, tasks, usage, room, addAgent, report, start, events, told } = setup();
  const [strong, light, mine, other] = [addAgent('strong'), addAgent('light'), addAgent('mine', 'claude', 'joined'), addAgent('other', 'codex')];
  const create = (title: string) => tasks.create({ roomId: room, title, detail: 'x', createdBy: 'user' }).id;
  const [first, second, third] = [create('First'), create('Second'), create('Third')];
  for (const [task, agent] of [[first, strong], [second, mine], [third, other]] as const) tasks.assign(task, agent);
  const { lease } = tasks.claim(strong, first);
  tasks.claim(mine, second);
  tasks.claim(other, third);
  report(99.9);
  expect(usage.availability(strong)).toEqual({ available: true });
  expect(tasks.get(first).holderId).toBe(strong);

  const reset = start + 5 * HOUR;
  const seen = events('agent.updated').length;
  const updates = () => events('agent.updated').slice(seen).map(({ data }) => data.agent);
  report(100);
  for (const id of [strong, light, mine]) {
    expect(usage.availability(id)).toEqual({ available: false, until: reset, reason: expect.stringMatching(/"5 hours" usage limit is used up until/) });
    expect(rooms.agent(id)).toMatchObject({ limitedUntil: reset, status: 'idle' });
  }
  expect(usage.availability(other)).toEqual({ available: true });
  expect(updates()).toEqual([strong, light, mine].map(rooms.agent));

  // Freed; the owner's own session keeps its task.
  expect(tasks.get(first)).toMatchObject({ status: 'open', holderId: null });
  expect(tasks.get(second)).toMatchObject({ status: 'planning', holderId: mine });
  expect(tasks.get(third).holderId).toBe(other);
  expect(codeOf(() => tasks.submitPlan(strong, first, lease, 'Late'))).toBe('stale_lease');
  expect(codeOf(() => tasks.claim(strong, first))).toBe('conflict');
  // An agent that joins later uses the same account.
  const late = addAgent('late');
  expect(usage.availability(late)).toMatchObject({ available: false, until: reset });
  report(100);
  expect(told()).toHaveLength(1);
  ctx.clock.now = reset - 1;
  usage.expire();
  expect(usage.availability(strong)).toMatchObject({ available: false });
  expect(updates()).toHaveLength(4);

  ctx.clock.now = reset;
  expect(usage.availability(strong)).toEqual({ available: true });
  expect(tasks.claim(strong, first).lease).toBeGreaterThan(lease);
  usage.expire();
  usage.expire();
  expect(updates().slice(4)).toEqual([strong, light, mine, late].map(rooms.agent));
  expect(updates().at(-1)).toMatchObject({ limitedUntil: null });
  expect(tasks.get(first).holderId).toBe(strong);
});

test('limit ends with a lower reading, its last reset, or an hour if no reset is known', () => {
  const { ctx, usage, addAgent, report, start, limitsOf, events } = setup();
  const agent = addAgent('a');
  const until = () => {
    const state = usage.availability(agent);
    return state.available ? null : state.until;
  };
  report(100);
  report(100, start + 50 * HOUR, '7 days');
  expect(until()).toBe(start + 50 * HOUR);
  expect(usage.fullest(agent)).toEqual({ label: '7 days', usedPercent: 100, resetsAt: start + 50 * HOUR });
  report(5, start + 60 * HOUR, '7 days');
  expect(until()).toBe(start + 5 * HOUR);
  report(6);
  report(100, start + 50 * HOUR, '7 days, Opus');
  expect(until()).toBeNull();
  expect(usage.fullest(agent)).toEqual({ label: FIVE_HOURS, usedPercent: 6, resetsAt: start + 5 * HOUR });

  // A figure whose reset time has passed no longer counts, even when it arrives late.
  report(100);
  ctx.clock.now = start + 5 * HOUR;
  expect(until()).toBeNull();
  expect(limitsOf(agent)).toMatchObject([{ label: '7 days' }, { label: '7 days, Opus' }]);
  report(100);
  expect(until()).toBeNull();
  const seen = events('usage.updated').length;
  ctx.clock.now = start + 60 * HOUR;
  usage.expire();
  expect(limitsOf(agent)).toBeNull();
  expect(events('usage.updated')).toHaveLength(seen + 1);

  report(100, null);
  expect(until()).toBe(start + 61 * HOUR);
  expect(usage.fullest(agent)?.resetsAt).toBe(start + 61 * HOUR);
  ctx.clock.now = start + 61 * HOUR;
  usage.expire();
  expect(until()).toBeNull();
  expect(usage.fullest(agent)).toBeNull();
  // The figure stays, because nothing says it is over.
  expect(limitsOf(agent)).toMatchObject([{ usedPercent: 100, reportedAt: start + 60 * HOUR }]);
});

test('context size and cost belong to one agent', () => {
  const { usage, room, addAgent, events, start } = setup();
  const [a, b] = [addAgent('a', 'acp'), addAgent('b', 'acp')];
  const limits = [{ label: 'Day', usedPercent: 10, resetsAt: start + HOUR }];
  usage.recordTurn(a, { limits, contextUsed: 5000, contextSize: 200_000, cost: '0.12 USD' });
  expect(usage.list(room)).toMatchObject([
    { agentId: a, limits: [{ usedPercent: 10 }], contextUsed: 5000, contextSize: 200_000, cost: '0.12 USD' },
    { agentId: b, limits: [{ usedPercent: 10 }], ...noSession },
  ]);
  expect(events('usage.updated').map(({ data }) => data)).toEqual([{ usage: usage.list(room) }]);
  // What a report leaves out stays, and `record` is about the account only.
  usage.recordTurn(a, { limits: [], contextUsed: 6000 });
  usage.recordTurn(a, { limits, contextUsed: 6000 });
  usage.record('acp', { limits, contextUsed: 1, cost: '9 USD' });
  expect(usage.list(room)[0]).toMatchObject({ contextUsed: 6000, contextSize: 200_000, cost: '0.12 USD' });
  expect(events('usage.updated')).toHaveLength(2);
});

test('poll asks each product in use, and one failure does not stop the others', async () => {
  const [good, unused, silent] = [fakeAdapter(), fakeAdapter(), fakeAdapter()];
  good.accountUsage = { limits: [{ label: 'Day', usedPercent: 12, resetsAt: null }] };
  unused.usage = vi.fn(async () => null);
  const broken = Object.assign(fakeAdapter(), { usage: () => Promise.reject(new Error('gone')) });
  const { usage: _, ...unable } = fakeAdapter();
  const adapters = Object.entries<AgentAdapter>({ broken, good, unused, silent, unable });
  const { usage, addAgent, room } = setup(new Map(adapters));
  for (const platform of ['good', 'broken', 'silent', 'unable']) addAgent(platform, platform);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  await usage.poll();
  expect(usage.list(room).map(({ limits }) => limits?.[0]?.usedPercent)).toEqual([12, undefined, undefined, undefined]);
  expect(log).toHaveBeenCalledOnce();
  expect(unused.usage).not.toHaveBeenCalled();
});
