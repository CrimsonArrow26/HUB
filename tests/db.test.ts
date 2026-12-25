import { join } from 'node:path';
import { expect, test } from 'vitest';
import { openDb, type Db } from '../src/server/db.ts';
import { addAgent, addRoom, tempDb, tempDir } from './helpers.ts';

const schema = (db: Db) => db.sql.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY name').all();
const version = (db: Db) => db.sql.prepare('PRAGMA user_version').get();
const roomIds = (db: Db) => db.sql.prepare('SELECT id FROM rooms ORDER BY id').all().map((row) => row.id);

test('migrations run twice without change', () => {
  const dir = tempDir();
  const first = tempDb(dir);
  addRoom(first, 'r1');
  const before = { schema: schema(first), version: version(first) };
  first.close();

  const second = tempDb(dir);
  expect({ schema: schema(second), version: version(second) }).toEqual(before);
  expect(roomIds(second)).toEqual(['r1']);
});

test('every table in the protocol exists', () => {
  const names = schema(tempDb()).filter((row) => row.type === 'table').map((row) => row.name);
  expect(names).toEqual(
    expect.arrayContaining([
      'rooms', 'agents', 'messages', 'deliveries', 'tasks', 'runs', 'approvals', 'allowed_commands', 'turns', 'events',
    ]),
  );
});

test('database from a newer hub is refused and left alone', () => {
  const dir = tempDir();
  const db = tempDb(dir);
  db.sql.exec('PRAGMA user_version = 999');
  db.close();
  expect(() => openDb(join(dir, 'hub.db'))).toThrow(/newer version/);
});

test('foreign keys are enforced', () => {
  const db = tempDb();
  expect(() => addAgent(db, 'a1', 'missing-room')).toThrow(/FOREIGN KEY/);
});

test('outer failure undoes nested work', () => {
  const db = tempDb();
  expect(() =>
    db.tx(() => {
      db.tx(() => addRoom(db, 'inner'));
      throw new Error('outer failed');
    }),
  ).toThrow('outer failed');
  expect(roomIds(db)).toEqual([]);
});

test('nested failure the outer handles undoes only the nested work', () => {
  const db = tempDb();
  const notified: string[] = [];
  db.tx(() => {
    addRoom(db, 'outer');
    db.afterCommit(() => notified.push('outer'));
    expect(() =>
      db.tx(() => {
        addRoom(db, 'inner');
        db.afterCommit(() => notified.push('inner'));
        throw new Error('inner failed');
      }),
    ).toThrow('inner failed');
  });
  expect(roomIds(db)).toEqual(['outer']);
  expect(notified).toEqual(['outer']);
});

test('async work in a transaction is refused', () => {
  const db = tempDb();
  expect(() =>
    db.tx(async () => {
      addRoom(db, 'r1');
    }),
  ).toThrow(/synchronous/);
  expect(roomIds(db)).toEqual([]);
});
