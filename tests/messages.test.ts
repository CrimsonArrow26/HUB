import { expect, test } from 'vitest';
import { createMessages } from '../src/server/messages.ts';
import { createRooms } from '../src/server/rooms.ts';
import { codeOf, tempDir, testCtx } from './helpers.ts';

function setup(dir = tempDir()) {
  const ctx = testCtx(dir);
  const rooms = createRooms(ctx);
  const messages = createMessages(ctx);
  const addRoom = () => rooms.create({ name: 'Room', projectPath: 'C:\\project', goal: '' }).id;
  const addAgent = (roomId: string, name: string) =>
    rooms.addAgent({ roomId, name, platform: 'fake', roles: ['builder'], mode: 'hub' }).id;
  const room = addRoom();
  const [a, b, c] = [addAgent(room, 'a'), addAgent(room, 'b'), addAgent(room, 'c')];
  const texts = (agentId: string) => messages.pending(agentId).map((message) => message.text);
  return { ctx, rooms, messages, addRoom, addAgent, room, a, b, c, texts };
}

test('unacknowledged message survives restart', () => {
  const dir = tempDir();
  const { ctx, messages, room, a, b } = setup(dir);
  const read = messages.send({ roomId: room, from: a, to: b, text: 'first' });
  const unread = messages.send({ roomId: room, from: a, to: b, text: 'second' });
  messages.ack(b, read.id);
  ctx.db.close();

  expect(createMessages(testCtx(dir)).pending(b)).toEqual([{ ...unread, direct: true }]);
});

test('ack removes only messages up to that id', () => {
  const { messages, room, a, b, c, texts } = setup();
  messages.send({ roomId: room, from: a, to: 'all', text: 'one' });
  const second = messages.send({ roomId: room, from: a, to: 'all', text: 'two' });
  messages.send({ roomId: room, from: a, to: 'all', text: 'three' });
  messages.ack(b, second.id);
  expect(texts(b)).toEqual(['three']);
  expect(texts(c)).toEqual(['one', 'two', 'three']);
  messages.ack(b, second.id - 1);
  expect(texts(b)).toEqual(['three']);
});

test('broadcast reaches everyone but the sender', () => {
  const { messages, addRoom, addAgent, room, a, b, c, texts } = setup();
  const outsider = addAgent(addRoom(), 'outsider');
  messages.send({ roomId: room, from: a, to: 'all', text: 'from a' });
  messages.send({ roomId: room, from: 'user', to: 'all', text: 'from you' });
  expect(texts(a)).toEqual(['from you']);
  expect(texts(b)).toEqual(['from a', 'from you']);
  expect(texts(c)).toEqual(['from a', 'from you']);
  expect(texts(outsider)).toEqual([]);
});

test('pending says which messages were direct', () => {
  const { messages, room, a, b, c, texts } = setup();
  messages.send({ roomId: room, from: 'user', to: 'all', text: 'everyone' });
  messages.send({ roomId: room, from: a, to: b, text: 'you' });
  messages.send({ roomId: room, from: a, to: 'user', text: 'owner' });
  expect(messages.pending(b)).toMatchObject([
    { text: 'everyone', direct: false },
    { text: 'you', direct: true, from: a, to: b },
  ]);
  expect(texts(c)).toEqual(['everyone']);
});

test('agent cannot message another room', () => {
  const { ctx, messages, addRoom, addAgent, room, a } = setup();
  const otherRoom = addRoom();
  const outsider = addAgent(otherRoom, 'outsider');
  const before = ctx.events.after(otherRoom, 0, 10);
  expect(codeOf(() => messages.send({ roomId: otherRoom, from: a, to: outsider, text: 'hi' }))).toBe('forbidden');
  expect(codeOf(() => messages.send({ roomId: otherRoom, from: a, to: 'all', text: 'hi' }))).toBe('forbidden');
  expect(codeOf(() => messages.send({ roomId: room, from: a, to: outsider, text: 'hi' }))).toBe('not_found');
  expect(messages.pending(outsider)).toEqual([]);
  expect(ctx.events.after(otherRoom, 0, 10)).toEqual(before);
});

test('message to yourself, an unknown room or about an unknown task is refused', () => {
  const { messages, room, a, b } = setup();
  expect(codeOf(() => messages.send({ roomId: room, from: a, to: a, text: 'hi' }))).toBe('invalid');
  expect(codeOf(() => messages.send({ roomId: 'missing', from: 'user', to: 'all', text: 'hi' }))).toBe('not_found');
  expect(codeOf(() => messages.send({ roomId: room, from: a, to: b, text: 'hi', taskId: 'missing' }))).toBe('not_found');
  expect(codeOf(() => messages.pending('missing'))).toBe('not_found');
});

test('message over 32 KB is refused with a clear error', () => {
  const { messages, room, a, b, texts } = setup();
  const send = (text: string) => messages.send({ roomId: room, from: a, to: b, text });
  const largest = 'é'.repeat(16 * 1024);
  send(largest);
  expect(codeOf(() => send(`${largest}x`))).toBe('invalid');
  expect(() => send(`${largest}x`)).toThrow(/32 KB/);
  for (const empty of ['', ' \n\t']) expect(codeOf(() => send(empty))).toBe('invalid');
  expect(texts(b)).toEqual([largest]);
});

test('sent message is announced with its event', () => {
  const { ctx, messages, room, a, b } = setup();
  const message = messages.send({ roomId: room, from: a, to: b, text: 'hi' });
  expect(message).toEqual({
    id: message.id, roomId: room, from: a, to: b, text: 'hi', taskId: null, createdAt: ctx.clock.now,
  });
  expect(ctx.events.after(room, 0, 10).at(-1)).toMatchObject({ type: 'message.created', data: { message } });
});

test('only messages between agents count towards the no-progress limit', () => {
  const { rooms, messages, addRoom, addAgent, room, a, b } = setup();
  const count = () => rooms.get(room).messagesWithoutProgress;
  messages.send({ roomId: room, from: 'user', to: a, text: 'hi' });
  messages.send({ roomId: room, from: 'hub', to: 'all', text: 'hi' });
  messages.send({ roomId: room, from: a, to: 'user', text: 'hi' });
  expect(count()).toBe(0);
  messages.send({ roomId: room, from: a, to: b, text: 'hi' });
  messages.send({ roomId: room, from: b, to: 'all', text: 'hi' });
  expect(count()).toBe(2);

  const quiet = addRoom();
  messages.send({ roomId: quiet, from: addAgent(quiet, 'alone'), to: 'all', text: 'anyone?' });
  expect(rooms.get(quiet).messagesWithoutProgress).toBe(0);
});
