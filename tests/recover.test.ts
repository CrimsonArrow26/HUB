import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, onTestFinished, test, vi } from 'vitest';
import { noteChild, openProcess } from '../src/server/adapters/process.ts';
import { startHub } from '../src/server/main.ts';
import { lockData, trackProcesses } from '../src/server/recover.ts';
import { tempDb, tempDir } from './helpers.ts';

const WAIT = { timeout: 15_000, interval: 50 };
const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

test('leftover programs are stopped only if PID and start time both match', async () => {
  const db = tempDb();
  const open = () => {
    const from = Date.now();
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true });
    onTestFinished(() => void child.kill());
    return { child, from };
  };
  const untrack = await trackProcesses(db);
  const [mine, other] = [open(), open()];
  for (const { child, from } of [mine, other]) noteChild(child, from);
  // As if the hub had been killed here.
  untrack();
  const rows = () => db.sql.prepare('SELECT pid FROM processes').all().map(({ pid }) => pid);
  expect(rows()).toEqual(expect.arrayContaining([mine.child.pid, other.child.pid]));
  // The number of the second now belongs to a program that started at another time. A third is long gone.
  db.sql.prepare('UPDATE processes SET started_from = started_from - 60000, started_to = started_to - 60000, seen_at = seen_at - 60000 WHERE pid = ?').run(other.child.pid!);
  db.sql.prepare('INSERT INTO processes VALUES (999999996, 1, 2, 2)').run();

  (await trackProcesses(db))();
  await vi.waitFor(() => expect(isAlive(mine.child.pid!)).toBe(false), WAIT);
  expect(isAlive(other.child.pid!)).toBe(true);
  expect(rows()).toEqual([]);
});

// Without Windows' own way to tie programs together, the record has to do.
test.each(['--no-experimental-ffi', '--experimental-ffi'])('an agent behind a .cmd file is stopped after its hub was killed, and a stranger with the same parent number is not (%s)', async (flag) => {
  const dir = tempDir();
  const pidFile = join(dir, 'pid.txt');
  writeFileSync(join(dir, 'agent.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000);`);
  writeFileSync(join(dir, 'agent.cmd'), '@node "%~dp0agent.mjs"\r\n');
  const src = (path: string) => JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', 'src', 'server', path)).href);
  writeFileSync(join(dir, 'hub.ts'), `
    import { openDb } from ${src('db.ts')};
    import { trackProcesses } from ${src('recover.ts')};
    import { openProcess } from ${src('adapters/process.ts')};
    await trackProcesses(openDb(${JSON.stringify(join(dir, 'hub.db'))}));
    await openProcess({ file: ${JSON.stringify(join(dir, 'agent.cmd'))}, args: [], cwd: ${JSON.stringify(dir)}, env: process.env, onLine() {} });
  `);
  const hub = spawn(process.execPath, [flag, join(dir, 'hub.ts')], { windowsHide: true });
  const pid = await vi.waitFor(() => Number(readFileSync(pidFile, 'utf8')) || expect.fail('Not started'), WAIT);
  onTestFinished(() => void (isAlive(pid) && process.kill(pid)));
  const db = tempDb(dir);
  const record = () => db.sql.prepare('SELECT * FROM processes').get()!;
  await vi.waitFor(() => expect(record().seen_at).toBeGreaterThan(Number(record().started_to)), WAIT);
  const gone = new Promise((done) => hub.once('exit', done));
  hub.kill('SIGKILL');
  await gone;
  if (flag === '--experimental-ffi') return vi.waitFor(() => expect(isAlive(pid)).toBe(false), WAIT);
  expect(isAlive(pid)).toBe(true);

  const kept = record();
  db.sql.exec('UPDATE processes SET seen_at = started_from');
  (await trackProcesses(db))();
  expect(isAlive(pid)).toBe(true);
  db.sql.prepare('INSERT INTO processes VALUES (?, ?, ?, ?)').run(...(Object.values(kept) as number[]));
  (await trackProcesses(db))();
  await vi.waitFor(() => expect(isAlive(pid)).toBe(false), WAIT);
});

test('what cannot be stopped stays on record, and the record follows programs as they start and end', async () => {
  const db = tempDb();
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => errors.mockRestore());
  for (const pid of [5, 6]) db.sql.prepare('INSERT INTO processes VALUES (?, 100, 200, 200)').run(pid);
  const count = () => db.sql.prepare('SELECT count(*) AS n FROM processes').get()!.n;
  (await trackProcesses(db, { list: () => Promise.reject(new Error('No answer')) }))();
  expect(count()).toBe(2);
  const stop = async (pid: number) => {
    if (pid === 5) throw new Error('Refused');
  };
  const untrack = await trackProcesses(db, { list: async () => [5, 6].map((pid) => ({ pid, parent: 1, startedAt: 150 })), stop });
  onTestFinished(untrack);
  expect(count()).toBe(1);
  expect(errors).toHaveBeenCalledTimes(2);

  const program = await openProcess({ file: process.execPath, args: ['-e', 'process.stdin.resume()'], cwd: tempDir(), env: process.env, onLine() {} });
  expect(count()).toBe(2);
  await program.stop();
  expect(count()).toBe(1);
});

test('a second hub on the same data is refused, and closing frees it', async () => {
  const dataDir = join(tempDir(), 'data');
  const hub = await startHub({ port: 0, dataDir }, { adapters: new Map() });
  await expect(startHub({ port: 0, dataDir }, { adapters: new Map() })).rejects.toThrow(/already uses the data folder/);
  await hub.close();
  lockData(dataDir)();
});
