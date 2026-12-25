import type { EventData, EventType, HubEvent } from '../shared/types.ts';
import type { Db } from './db.ts';

export type Subscriber = (event: HubEvent) => void;

export type Events = {
  /** Call inside the `db.tx` that makes the state change, so both are saved together. */
  append(roomId: string, type: EventType, data: EventData): HubEvent;
  after(roomId: string, seq: number, limit: number): HubEvent[];
  subscribe(fn: Subscriber): () => void;
};

export function createEvents(db: Db, now: () => number): Events {
  const subscribers = new Set<Subscriber>();
  const insert = db.sql.prepare('INSERT INTO events (room_id, type, at, data) VALUES (?, ?, ?, ?)');
  const selectAfter = db.sql.prepare(
    'SELECT seq, room_id, type, at, data FROM events WHERE room_id = ? AND seq > ? ORDER BY seq LIMIT ?',
  );

  function publish(event: HubEvent): void {
    for (const fn of [...subscribers]) {
      try {
        fn(event);
      } catch (error) {
        console.error(`Event subscriber failed on ${event.type}:`, error);
      }
    }
  }

  return {
    append(roomId, type, data) {
      return db.tx(() => {
        const at = now();
        const json = JSON.stringify(data);
        const seq = Number(insert.run(roomId, type, at, json).lastInsertRowid);
        // Parsed back so live subscribers get exactly what a later replay returns.
        const event: HubEvent = { seq, roomId, type, at, data: JSON.parse(json) };
        db.afterCommit(() => publish(event));
        return event;
      });
    },
    after(roomId, seq, limit) {
      return selectAfter.all(roomId, seq, limit).map((row) => ({
        seq: Number(row.seq),
        roomId: String(row.room_id),
        type: row.type as EventType,
        at: Number(row.at),
        data: JSON.parse(String(row.data)),
      }));
    },
    subscribe(fn) {
      subscribers.add(fn);
      return () => void subscribers.delete(fn);
    },
  };
}
