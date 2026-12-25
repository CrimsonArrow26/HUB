import { expect, test } from 'vitest';
import { createRooms } from '../src/server/rooms.ts';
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
    codeOf(() => rooms.addAgent({ roomId: 'missing', name: 'a', platform: 'fake', role: 'builder', mode: 'hub' })),
  ).toBe('not_found');
});

test('agent is found by name in any letter case, in its own room only', () => {
  const { rooms, room } = setup();
  const other = rooms.create({ name: 'Other', projectPath: 'C:\\other', goal: '' });
  const claude = rooms.addAgent({ roomId: room.id, name: 'Claude', platform: 'claude', role: 'builder', mode: 'hub' });
  expect(rooms.agentByName(room.id, 'cLAUDE')).toEqual(claude);
  expect(rooms.agents(room.id)).toEqual([claude]);
  expect(codeOf(() => rooms.agentByName(other.id, 'Claude'))).toBe('not_found');
  expect(() => rooms.agentByName(room.id, 'bob')).toThrow(/bob.*Claude/);
});

test('agent name must be unique in the room and usable after an @', () => {
  const { ctx, rooms, room } = setup();
  const add = (name: string, roomId = room.id) =>
    rooms.addAgent({ roomId, name, platform: 'fake', role: 'builder', mode: 'hub' });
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
    rooms.addAgent({ roomId: room.id, name: `agent-${++count}`, platform, role: 'builder', mode: 'joined' });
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
  const agent = rooms.addAgent({ roomId: room.id, name: 'a', platform: 'fake', role: 'tester', mode: 'joined' });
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
