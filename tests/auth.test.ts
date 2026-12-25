import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { createAuth } from '../src/server/auth.ts';
import { addAgent, addRoom, tempDb, tempDir } from './helpers.ts';

function setup() {
  const dir = tempDir();
  const db = tempDb(dir);
  addRoom(db, 'r1');
  addAgent(db, 'a1', 'r1');
  return { dir, db, auth: createAuth(db, dir) };
}

test('database never contains a raw agent token', () => {
  const { dir, auth } = setup();
  const token = auth.issueAgent('a1');
  expect(auth.identify(`Bearer ${token}`)).toEqual({ kind: 'agent', agentId: 'a1', roomId: 'r1' });

  const files = readdirSync(dir).filter((name) => name.startsWith('hub.db'));
  expect(files).toContain('hub.db-wal');
  for (const file of files) {
    const bytes = readFileSync(join(dir, file));
    expect(bytes.includes(token)).toBe(false);
    expect(bytes.includes(auth.uiToken())).toBe(false);
  }
});

test('revoked, missing and malformed tokens identify nobody', () => {
  const { auth } = setup();
  const replaced = auth.issueAgent('a1');
  const revoked = auth.issueAgent('a1');
  expect(auth.identify(`Bearer ${replaced}`)).toBeNull();
  auth.revoke('a1');

  const ui = auth.uiToken();
  const headers = [undefined, '', 'Bearer', 'Bearer ', 'Bearer null', `Bearer ${revoked}`, ui, `Basic ${ui}`, `Bearer ${ui}x`, `Bearer ${ui} ${ui}`];
  for (const header of headers) expect(auth.identify(header), String(header)).toBeNull();
});

test('token for an unknown agent is refused', () => {
  expect(() => setup().auth.issueAgent('missing')).toThrow(/missing/);
});

test('UI token stays the same after a restart', () => {
  const { dir, db, auth } = setup();
  const token = auth.uiToken();
  expect(readFileSync(join(dir, 'ui-token'), 'utf8')).toBe(token);

  const restarted = createAuth(db, dir);
  expect(restarted.uiToken()).toBe(token);
  expect(restarted.identify(`Bearer ${token}`)).toEqual({ kind: 'ui' });
  expect(readdirSync(dir).filter((name) => name.startsWith('ui-token'))).toEqual(['ui-token']);
});

test('damaged UI token file stops the hub without showing its content', () => {
  const { dir, db } = setup();
  writeFileSync(join(dir, 'ui-token'), 'short');
  expect(() => createAuth(db, dir)).toThrow(/ui-token.*Delete it/);
  expect(() => createAuth(db, dir)).not.toThrow(/short/);
});
