import { expect, test } from 'vitest';
import { createRooms } from '../src/server/rooms.ts';
import type { Role } from '../src/shared/types.ts';
import { codeOf, testCtx } from './helpers.ts';

function setup() {
  const ctx = testCtx();
  const rooms = createRooms(ctx);
  const room = rooms.create({ name: 'Shop', projectPath: 'C:\\my shop', goal: 'Add a cart' });
  return { ctx, rooms, room };
}

test('room starts unpaused with the default limits', () => {
  const { ctx, rooms, room } = setup();
  expect(rooms.get(room.id)).toEqual(room);
  expect(room).toMatchObject({
    name: 'Shop', projectPath: 'C:\\my shop', goal: 'Add a cart', pausedReason: null,
    turnLimit: 40, messageLimit: 6, messagesWithoutProgress: 0, createdAt: ctx.clock.now,
  });
  expect(ctx.events.after(room.id, 0, 10)).toMatchObject([{ type: 'room.updated', data: { room } }]);
});

test('room without a name or project folder is refused', () => {
  const { rooms } = setup();
  expect(codeOf(() => rooms.create({ name: ' ', projectPath: 'C:\\x', goal: '' }))).toBe('invalid');
  expect(codeOf(() => rooms.create({ name: 'x', projectPath: '', goal: '' }))).toBe('invalid');
});

test('unknown room and agent are reported as not found', () => {
  const { rooms } = setup();
  expect(codeOf(() => rooms.get('missing'))).toBe('not_found');
  expect(codeOf(() => rooms.agent('missing'))).toBe('not_found');
  expect(codeOf(() => rooms.agents('missing'))).toBe('not_found');
  expect(codeOf(() => rooms.setPaused('missing', 'why'))).toBe('not_found');
  expect(
    codeOf(() => rooms.addAgent({ roomId: 'missing', name: 'a', platform: 'fake', roles: ['builder'], mode: 'hub' })),
  ).toBe('not_found');
});

test('agent is found by name in any letter case, in its own room only', () => {
  const { rooms, room } = setup();
  const other = rooms.create({ name: 'Other', projectPath: 'C:\\other', goal: '' });
  const claude = rooms.addAgent({ roomId: room.id, name: 'Claude', platform: 'claude', roles: ['builder'], mode: 'hub' });
  expect(rooms.agentByName(room.id, 'cLAUDE')).toEqual(claude);
  expect(rooms.agents(room.id)).toEqual([claude]);
  expect(codeOf(() => rooms.agentByName(other.id, 'Claude'))).toBe('not_found');
  expect(() => rooms.agentByName(room.id, 'bob')).toThrow(/bob.*Claude/);
});

test('agent name must be unique in the room and usable after an @', () => {
  const { ctx, rooms, room } = setup();
  const add = (name: string, roomId = room.id) =>
    rooms.addAgent({ roomId, name, platform: 'fake', roles: ['builder'], mode: 'hub' });
  add('claude');
  expect(codeOf(() => add('CLAUDE'))).toBe('conflict');
  for (const name of ['', 'two words', 'All', 'user', 'HUB', '@x', 'a\nb', 'a\n', 'x'.repeat(33)]) {
    expect(codeOf(() => add(name)), name).toBe('invalid');
  }
  add('claude', rooms.create({ name: 'Other', projectPath: 'C:\\other', goal: '' }).id);
  expect(ctx.events.after(room.id, 0, 10).map((event) => event.type)).toEqual(['room.updated', 'agent.updated']);
});

test('any platform can join, and several agents can share one platform and role', () => {
  const { rooms, room } = setup();
  let count = 0;
  const add = (platform: string) =>
    rooms.addAgent({ roomId: room.id, name: `agent-${++count}`, platform, roles: ['builder'], mode: 'joined' });
  for (const platform of ['opencode', 'opencode', 'freebuff', '4-you', 'x'.repeat(40)]) {
    expect(add(platform).platform).toBe(platform);
  }
  for (const platform of ['', 'OpenCode', 'open code', 'open_code', 'opencode\n', 'é', 'x'.repeat(41)]) {
    expect(codeOf(() => add(platform)), platform).toBe('invalid');
  }
  expect(rooms.agents(room.id)).toHaveLength(5);
});

test('agent records and events never include the token hash', () => {
  const { ctx, rooms, room } = setup();
  const agent = rooms.addAgent({ roomId: room.id, name: 'a', platform: 'fake', roles: ['tester'], mode: 'joined' });
  ctx.db.sql.prepare('UPDATE agents SET token_hash = ?').run('secret-hash');
  expect(JSON.stringify([rooms.agent(agent.id), ctx.events.after(room.id, 0, 10)])).not.toMatch(/secret|token/i);
});

test('pausing and resuming each write one event', () => {
  const { ctx, rooms, room } = setup();
  const start = ctx.events.after(room.id, 0, 10).length;
  expect(rooms.setPaused(room.id, 'Turn limit reached').pausedReason).toBe('Turn limit reached');
  rooms.setPaused(room.id, 'Turn limit reached');
  expect(rooms.get(room.id).pausedReason).toBe('Turn limit reached');
  rooms.setPaused(room.id, null);
  expect(rooms.get(room.id).pausedReason).toBeNull();
  expect(ctx.events.after(room.id, 0, 10).slice(start)).toMatchObject([
    { type: 'room.updated', data: { room: { pausedReason: 'Turn limit reached' } } },
    { type: 'room.updated', data: { room: { pausedReason: null } } },
  ]);
  expect(codeOf(() => rooms.setPaused(room.id, ' '))).toBe('invalid');
});

test('agent can have several roles, each kept once, and needs at least one', () => {
  const { ctx, rooms, room } = setup();
  const add = (name: string, roles: Role[]) => rooms.addAgent({ roomId: room.id, name, platform: 'fake', roles, mode: 'hub' });
  const agent = add('a', ['planner', 'reviewer', 'planner']);
  expect(agent.roles).toEqual(['planner', 'reviewer']);
  expect(rooms.agent(agent.id)).toEqual(agent);
  expect(rooms.agents(room.id)).toEqual([agent]);
  expect(rooms.agentByName(room.id, 'a')).toEqual(agent);
  expect(ctx.events.after(room.id, 0, 10).at(-1)?.data).toEqual({ agent });
  expect(codeOf(() => add('b', []))).toBe('invalid');
  expect(codeOf(() => add('b', ['boss' as Role]))).toBe('invalid');
});

test('model, effort and level are kept, changed and checked', () => {
  const { ctx, rooms, room } = setup();
  const base = { roomId: room.id, platform: 'fake', roles: ['builder' as const], mode: 'hub' as const };
  expect(rooms.addAgent({ ...base, name: 'plain' })).toMatchObject({ model: null, effort: null, level: 'standard' });
  const { id } = rooms.addAgent({ ...base, name: 'big', model: 'anthropic/opus [1m]', effort: 'auto', level: 'strong' });
  expect(rooms.agent(id)).toMatchObject({ model: 'anthropic/opus [1m]', effort: 'auto', level: 'strong' });

  const changed = rooms.updateAgent(id, { model: null, level: 'light' });
  expect(changed).toMatchObject({ model: null, effort: 'auto', level: 'light' });
  const last = () => ctx.events.after(room.id, 0, 100).at(-1);
  expect(last()).toMatchObject({ type: 'agent.updated', data: { agent: changed } });
  const failed = rooms.setAgentStatus(id, 'failed', 'Three turns failed');
  expect(failed).toMatchObject({ status: 'failed', statusReason: 'Three turns failed' });
  const seq = last()?.seq;
  rooms.updateAgent(id, { level: 'light' });
  rooms.setAgentStatus(id, 'failed', 'Three turns failed');
  for (const changes of [{ model: '' }, { model: '--dangerous' }, { model: 'a\nb' }, { effort: '' }, { effort: 'very high' }]) {
    expect(codeOf(() => rooms.updateAgent(id, changes)), JSON.stringify(changes)).toBe('invalid');
    expect(codeOf(() => rooms.addAgent({ ...base, name: 'other', ...changes }))).toBe('invalid');
  }
  expect(last()?.seq).toBe(seq);
  expect(rooms.setAgentStatus(id, 'idle')).toMatchObject({ status: 'idle', statusReason: null });
});

test('resuming resets the turn and no-progress counts', () => {
  const { ctx, rooms, room } = setup();
  ctx.db.sql.exec('UPDATE rooms SET turns_used = 40, messages_without_progress = 6');
  expect(rooms.setPaused(room.id, null)).toMatchObject({ turnsUsed: 40, messagesWithoutProgress: 6 });
  expect(rooms.setPaused(room.id, 'Turn limit reached')).toMatchObject({ turnsUsed: 40, messagesWithoutProgress: 6 });
  const resumed = rooms.setPaused(room.id, null);
  expect(resumed).toMatchObject({ pausedReason: null, turnsUsed: 0, messagesWithoutProgress: 0 });
  expect(rooms.get(room.id)).toEqual(resumed);
  expect(ctx.events.after(room.id, 0, 10).at(-1)?.data.room).toEqual(resumed);
});

test('owner changes the goal', () => {
  const { ctx, rooms, room } = setup();
  const changed = rooms.setGoal(room.id, 'Add a wish list');
  expect(changed).toEqual({ ...room, goal: 'Add a wish list' });
  expect(rooms.get(room.id)).toEqual(changed);
  rooms.setGoal(room.id, 'Add a wish list');
  expect(ctx.events.after(room.id, 0, 10)).toMatchObject([
    { data: { room } },
    { type: 'room.updated', data: { room: changed } },
  ]);
  const tooLong = 'x'.repeat(16 * 1024 + 1);
  for (const goal of ['', ' \n', tooLong]) expect(codeOf(() => rooms.setGoal(room.id, goal))).toBe('invalid');
  expect(codeOf(() => rooms.create({ name: 'x', projectPath: 'C:\\x', goal: tooLong }))).toBe('invalid');
  expect(codeOf(() => rooms.setGoal('missing', 'x'))).toBe('not_found');
  expect(rooms.get(room.id)).toEqual(changed);
});

test('new goal restarts the turn and no-progress counts', () => {
  const { ctx, rooms, room } = setup();
  ctx.db.sql.exec('UPDATE rooms SET turns_used = 40, messages_without_progress = 6');
  expect(rooms.setGoal(room.id, room.goal)).toMatchObject({ turnsUsed: 40, messagesWithoutProgress: 6 });
  const changed = rooms.setGoal(room.id, 'Add a wish list');
  expect(changed).toMatchObject({ goal: 'Add a wish list', turnsUsed: 0, messagesWithoutProgress: 0 });
  expect(rooms.get(room.id)).toEqual(changed);
  expect(ctx.events.after(room.id, 0, 10).at(-1)?.data.room).toEqual(changed);
});

test('list returns every room, oldest first', () => {
  const { rooms, room } = setup();
  const other = rooms.create({ name: 'Other', projectPath: 'C:\\other', goal: '' });
  expect(rooms.list()).toEqual([room, other]);
});

test('seen records when an agent last called, without an event', () => {
  const { ctx, rooms, room } = setup();
  const agent = rooms.addAgent({ roomId: room.id, name: 'a', platform: 'fake', roles: ['builder'], mode: 'joined' });
  expect(agent.lastSeenAt).toBeNull();
  const before = ctx.events.after(room.id, 0, 10);
  rooms.seen(agent.id);
  expect(rooms.agent(agent.id).lastSeenAt).toBe(ctx.clock.now);
  expect(ctx.events.after(room.id, 0, 10)).toEqual(before);
});
