import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { cpSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, onTestFinished, test, vi } from 'vitest';
import { ensureHub } from '../src/cli/launch.ts';
import { createAuth } from '../src/server/auth.ts';
import { openDb } from '../src/server/db.ts';
import { buildId } from '../src/server/build.ts';
import { tempDir } from './helpers.ts';

test('the build id follows the server code', () => {
  const dir = tempDir();
  const source = fileURLToPath(new URL('../src/', import.meta.url));
  for (const part of ['server', 'shared']) cpSync(join(source, part), join(dir, part), { recursive: true });
  expect(buildId(dir)).toBe(buildId());
  writeFileSync(join(dir, 'shared', 'types.ts'), '// changed');
  expect(buildId(dir)).not.toBe(buildId());
});

test('a hub with earlier code is replaced, but not while something runs in it', async () => {
  const dataDir = tempDir();
  const db = openDb(join(dataDir, 'hub.db'));
  createAuth(db, dataDir);
  db.close();
  let working = ['claude'];
  let stops = 0;
  const old = createServer((request, response) => {
    response.setHeader('content-type', 'application/json').setHeader('connection', 'close');
    if (request.url === '/api/stop') {
      stops++;
      response.end('{"stopping":true}', () => old.close());
    } else response.end(JSON.stringify({ version: '0.1.0', stopping: false, rooms: [{ working, running: [] }] }));
  }).listen(0, '127.0.0.1');
  await once(old, 'listening');
  const config = { port: (old.address() as AddressInfo).port, dataDir };

  const kept = await ensureHub(config);
  expect([kept.started, stops]).toEqual([false, 0]);
  expect(kept.notice).toContain('claude');

  working = [];
  const { api, started, notice } = await ensureHub(config);
  onTestFinished(async () => void (await api.stopHub().catch(() => {})));
  expect([started, notice, stops]).toEqual([false, 'Agent Hub was updated, so the hub was restarted.', 1]);
  expect((await api.status()).build).toBe(buildId());
  // The one that runs now is current.
  expect(await ensureHub(config)).toMatchObject({ started: false });
  expect((await api.status()).build).toBe(buildId());
  await api.stopHub();
  // Windows keeps the folder until the hub's program has ended.
  await vi.waitFor(() => rmSync(dataDir, { recursive: true }), { timeout: 10_000, interval: 100 });
}, 40_000);
