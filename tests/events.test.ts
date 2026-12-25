import { expect, test, vi } from 'vitest';
import { createEvents } from '../src/server/events.ts';
import type { HubEvent } from '../src/shared/types.ts';
import { addRoom, tempDb } from './helpers.ts';

function setup() {
  const db = tempDb();
  addRoom(db, 'r1');
  addRoom(db, 'r2');
  let time = 1000;
  return { db, events: createEvents(db, () => time++) };
}

test('event rolls back with its transaction', () => {
  const { db, events } = setup();
  const heard: HubEvent[] = [];
  events.subscribe((event) => heard.push(event));
  expect(() =>
    db.tx(() => {
      events.append('r1', 'room.updated', {});
      throw new Error('stop');
    }),
  ).toThrow('stop');
  expect(events.after('r1', 0, 10)).toEqual([]);
  expect(heard).toEqual([]);
});

test('subscribers hear an event only after commit', () => {
  const { db, events } = setup();
  const heard: Array<{ event: HubEvent; inTransaction: boolean }> = [];
  const unsubscribe = events.subscribe((event) => heard.push({ event, inTransaction: db.sql.isTransaction }));

  const event = db.tx(() => {
    const appended = db.tx(() => events.append('r1', 'task.updated', { id: 't1' }));
    expect(heard).toEqual([]);
    return appended;
  });
  expect(heard).toEqual([{ event, inTransaction: false }]);

  unsubscribe();
  events.append('r1', 'task.updated', { id: 't2' });
  expect(heard).toHaveLength(1);
});

test('after(seq) returns later events in order', () => {
  const { events } = setup();
  const first = events.append('r1', 'message.created', { n: 1 });
  events.append('r2', 'message.created', { n: 2 });
  const third = events.append('r1', 'message.created', { n: 3 });
  const fourth = events.append('r1', 'message.created', { n: 4 });
  events.append('r1', 'message.created', { n: 5 });
  expect(events.after('r1', first.seq, 2)).toEqual([third, fourth]);
});

test('throwing subscriber does not stop the others or the caller', () => {
  const { events } = setup();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const heard: number[] = [];
  events.subscribe(() => {
    throw new Error('broken subscriber');
  });
  events.subscribe((event) => heard.push(event.seq));
  const event = events.append('r1', 'room.updated', {});
  expect(heard).toEqual([event.seq]);
  expect(log).toHaveBeenCalledOnce();
  log.mockRestore();
});

test('event appended by a subscriber reaches everyone after the current one', () => {
  const { events } = setup();
  events.subscribe((event) => {
    if (event.type === 'message.created') events.append('r1', 'turn.updated', {});
  });
  const heard: string[] = [];
  events.subscribe((event) => heard.push(event.type));
  events.append('r1', 'message.created', {});
  expect(heard).toEqual(['message.created', 'turn.updated']);
});
