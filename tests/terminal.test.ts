import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Worker } from 'node:worker_threads';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { Db } from '../src/server/db.ts';
import { createTerminal, MAX_OUTPUT_BYTES, type Run, type Terminal } from '../src/server/terminal.ts';
import type { HubEvent } from '../src/shared/types.ts';
import { addAgent, addRoom, codeOf, tempDir, testCtx } from './helpers.ts';

const node = process.execPath;
const fixture = join(import.meta.dirname, 'fixtures', 'terminal.mjs');
const token = `not-a-real-token_${'0123456789'.repeat(3)}`;

type Options = { env?: Record<string, string | undefined>; secrets?: string[] };

function setup({ env, secrets = [] }: Options = {}) {
  const dir = tempDir();
  const ctx = testCtx(dir);
  addRoom(ctx.db, 'room');
  addAgent(ctx.db, 'agent', 'room');
  const terminal = createTerminal({ ...ctx, env, secrets: () => secrets });
  onTestFinished(() => terminal.close());

  const base = { roomId: 'room', agentId: 'agent', cwd: dir };
  const run = (...args: string[]) => terminal.start({ ...base, command: args.join(' '), argv: [node, fixture, ...args] });
  const shell = (command: string, name: 'cmd' | 'powershell' = 'cmd') => terminal.start({ ...base, command, shell: name });

  /** Waits until `check` returns something, trying again after each event. */
  function until<T>(check: () => T | undefined | false): Promise<T> {
    return new Promise((resolve, reject) => {
      const attempt = () => {
        try {
          const found = check();
          if (!found) return;
          stop();
          resolve(found);
        } catch (error) {
          stop();
          reject(error);
        }
      };
      const stop = ctx.events.subscribe(attempt);
      attempt();
    });
  }
  const events = () => ctx.events.after('room', 0, 100_000);
  const latest = (id: string) => events().findLast((event) => isAbout(event, id) && event.data.run)?.data.run as Run | undefined;
  const finished = ({ id }: { id: string }) =>
    until(() => {
      const found = latest(id);
      return found?.status !== 'running' && found;
    });
  const output = ({ id }: { id: string }) => readAll(terminal, id);
  const seen = (target: { id: string }, pattern: RegExp) => until(() => output(target).match(pattern) ?? undefined);
  return { ctx, dir, terminal, base, run, shell, until, events, latest, finished, output, seen };
}

function isAbout(event: HubEvent, runId: string): boolean {
  return event.data.runId === runId || (event.data.run as Run | undefined)?.id === runId;
}

function readAll(terminal: Terminal, runId: string): string {
  let text = '';
  for (let from = 0; ; ) {
    const part = terminal.read(runId, from);
    text += part.text;
    if (part.next === part.run.outputBytes) return text;
    expect(part.next).toBeGreaterThan(from);
    from = part.next;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const pidIn = (match: RegExpMatchArray) => Number(match[1]);

function addAwaiting(db: Db, id: string, command: string, cwd: string, approval: { status: string; command?: string }): void {
  db.sql
    .prepare("INSERT INTO runs (id, room_id, agent_id, command, cwd, status, created_at) VALUES (?, 'room', 'agent', ?, ?, 'awaiting_approval', 0)")
    .run(id, command, cwd);
  db.sql
    .prepare("INSERT INTO approvals (id, room_id, run_id, command, cwd, reason, status, created_at) VALUES (?, 'room', ?, ?, ?, 'test', ?, 0)")
    .run(`approval-${id}`, id, approval.command ?? command, cwd, approval.status);
}

test('exit code and output are recorded', async () => {
  const { ctx, terminal, run, events, finished } = setup();
  ctx.clock.now = 5000;
  const started = run('exit', '7', 'héllo 😀');
  expect(started).toMatchObject({ status: 'running', exitCode: null, startedAt: 5000, endedAt: null, background: false });

  ctx.clock.now = 6000;
  const done = await finished(started);
  expect(done).toMatchObject({ status: 'exited', exitCode: 7, outputTruncated: false, endedAt: 6000 });
  const { text, next: size } = terminal.read(started.id);
  expect(text).toContain('héllo 😀\r\n');
  expect(size).toBe(Buffer.byteLength(text));
  expect(done.outputBytes).toBe(size);
  expect(ctx.db.sql.prepare('SELECT status, exit_code, output_bytes, pid FROM runs').get()).toMatchObject({
    status: 'exited', exit_code: 7, output_bytes: size, pid: expect.any(Number),
  });

  // The finish comes last, and the offsets cover all the output without gaps or text.
  const all = events();
  expect(all[0]).toMatchObject({ type: 'run.created', data: { run: { id: started.id, status: 'running' } } });
  expect(all.at(-1)).toMatchObject({ type: 'run.updated', data: { run: done } });
  let end = 0;
  for (const event of all.slice(1, -1)) {
    expect(event).toMatchObject({ type: 'run.output', data: { runId: started.id, from: end, to: expect.any(Number) } });
    expect(Object.keys(event.data)).toHaveLength(3);
    end = event.data.to as number;
  }
  expect(end).toBe(size);
});

test('a large last output is stored before the run is reported finished', async () => {
  const { shell, finished, output } = setup();
  const started = shell(`"${node}" -e "process.stdout.write('a'.repeat(400000) + 'THE-END', () => process.exit(-1))"`);
  // Windows exit codes have no sign.
  expect(await finished(started)).toMatchObject({ status: 'exited', exitCode: 4294967295 });
  expect(output(started)).toMatch(/a{400000}THE-END$/);
});

test('arguments reach a program unchanged, without a shell', async () => {
  const { run, finished, output } = setup();
  const args = ['two words', '& echo hacked', '%PATH%', '"quoted words"', 'say "hi"', 'ends in \\', 'a\\"b', '', '^|<>'];
  const started = run('args', ...args);
  await finished(started);
  expect(JSON.parse(output(started).match(/ARGS(.*)\r\n/)![1]!)).toEqual(args);
});

test('shell text runs exactly as written', async () => {
  const { shell, finished, output } = setup();
  const started = shell('echo "two  words" & echo ^& & set /a 6*7 & exit 5');
  expect(await finished(started)).toMatchObject({ status: 'exited', exitCode: 5 });
  expect(output(started)).toContain('"two  words" \r\n& \r\n42');
});

test('PowerShell runs text with several lines', async () => {
  const { shell, finished, output } = setup();
  const started = shell('$word = "café"\nWrite-Output "$word %OS%"\nexit 4', 'powershell');
  expect(await finished(started)).toMatchObject({ status: 'exited', exitCode: 4 });
  expect(output(started)).toContain('café %OS%\r\n');
});

test('text that cmd would run only in part is refused', () => {
  const { shell, events } = setup();
  for (const text of ['echo a\nwhoami', 'echo a\rwhoami', 'echo a\0', ' ', `echo ${'x'.repeat(9000)}`]) {
    expect(codeOf(() => shell(text))).toBe('invalid');
  }
  expect(events()).toEqual([]);
});

test('approved command runs its stored text, once', async () => {
  const { ctx, dir, terminal, finished, output, events } = setup();
  addAwaiting(ctx.db, 'yes', 'echo stored text', dir, { status: 'approved' });
  addAwaiting(ctx.db, 'pending', 'echo no', dir, { status: 'pending' });
  addAwaiting(ctx.db, 'denied', 'echo no', dir, { status: 'denied' });
  addAwaiting(ctx.db, 'swapped', 'echo no', dir, { status: 'approved', command: 'echo shown' });
  for (const runId of ['pending', 'denied', 'swapped']) {
    expect(codeOf(() => terminal.start({ runId, shell: 'cmd' }))).toBe('conflict');
  }
  expect(codeOf(() => terminal.start({ runId: 'missing', shell: 'cmd' }))).toBe('not_found');
  expect(events()).toEqual([]);

  const started = terminal.start({ runId: 'yes', shell: 'cmd' });
  expect(started).toMatchObject({ id: 'yes', status: 'running', command: 'echo stored text' });
  expect(codeOf(() => terminal.start({ runId: 'yes', shell: 'cmd' }))).toBe('conflict');
  await finished(started);
  expect(codeOf(() => terminal.start({ runId: 'yes', shell: 'cmd' }))).toBe('conflict');
  expect(output(started).match(/stored text/g)).toHaveLength(1);
});

test('stop ends the whole process tree', async () => {
  const { terminal, run, seen } = setup();
  const started = run('tree');
  const [, first, second] = await seen(started, /PID(\d+);[^]*PID(\d+);/);
  const pids = [Number(first), Number(second)];
  expect(pids.map(isAlive)).toEqual([true, true]);

  const [one, two] = await Promise.all([terminal.stop(started.id), terminal.stop(started.id)]);
  expect(pids.map(isAlive)).toEqual([false, false]);
  expect(one).toMatchObject({ status: 'stopped', exitCode: null, endedAt: expect.any(Number) });
  expect(two).toEqual(one);
  expect(await terminal.stop(started.id)).toEqual(one);
});

test('stopping a finished command keeps its result', async () => {
  const { terminal, run, finished } = setup();
  const started = run('exit', '0');
  const done = await finished(started);
  expect(await terminal.stop(started.id)).toEqual(done);
  expect(done.status).toBe('exited');
});

test('a program left in the terminal ends when its command does', async () => {
  const { shell, finished, seen } = setup();
  const started = shell(`start /b "" "${node}" "${fixture}" idle & exit 6`);
  const pid = pidIn(await seen(started, /PID(\d+);/));
  expect(await finished(started)).toMatchObject({ status: 'exited', exitCode: 6 });
  expect(isAlive(pid)).toBe(false);
});

test('output is capped at 5 MB and the command keeps running', async () => {
  const { terminal, run, until, latest, finished, events } = setup();
  // Three bytes, which don't divide 5 MB evenly.
  const started = run('flood', '€', '3000000');
  const capped = await until(() => latest(started.id)?.outputTruncated && latest(started.id));
  expect(capped).toMatchObject({ status: 'running' });

  // The key is read only after everything was printed, so output kept flowing past the limit.
  terminal.write(started.id, 'x');
  const done = await finished(started);
  expect(done).toMatchObject({ status: 'exited', exitCode: 3, outputTruncated: true });
  expect(done.outputBytes).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
  expect(done.outputBytes).toBeGreaterThan(MAX_OUTPUT_BYTES - 3);
  const last = terminal.read(started.id, done.outputBytes - 6);
  expect(last.text).toBe('€€');
  expect(events().length).toBeLessThan(60);
});

test('many small writes are stored in few batches', async () => {
  const { run, finished, output, events } = setup();
  const started = run('lines', 'a line', '20000');
  await finished(started);
  expect(output(started).match(/a line\r\n/g)).toHaveLength(20_000);
  expect(events().length).toBeLessThan(60);
});

test('reading in parts never splits a character or skips data', async () => {
  const { terminal, run, finished, output } = setup();
  const started = run('lines', 'aé€😀'.repeat(100), '700');
  const { outputBytes } = await finished(started);
  const whole = output(started);
  expect(whole.match(/aé€😀/g)).toHaveLength(70_000);
  expect(whole).not.toContain('\ufffd');
  expect(terminal.read(started.id).next).toBeLessThan(outputBytes);

  const bytes = Buffer.from(whole);
  for (let from = outputBytes - 40; from <= outputBytes; from++) {
    const part = terminal.read(started.id, from);
    expect(part.from).toBeLessThanOrEqual(from);
    expect(part.from).toBeGreaterThan(from - 4);
    expect(part.text).toBe(bytes.toString('utf8', part.from));
    expect(part.text).not.toContain('\ufffd');
  }
  expect(terminal.read(started.id, outputBytes + 10)).toMatchObject({ text: '', from: outputBytes, next: outputBytes });
  for (const from of [-1, 1.5, NaN]) expect(codeOf(() => terminal.read(started.id, from))).toBe('invalid');
  expect(codeOf(() => terminal.read('missing', 0))).toBe('not_found');
});

test('hub tokens are absent from the command environment', async () => {
  const env = { ...process.env, HUB_TOKEN: token, AGENT_HUB_DATA: 'x', OTHER: `Bearer ${token}`, KEPT: 'yes', GIT_PAGER: 'less' };
  const { terminal, base, run, finished, output } = setup({ env, secrets: [token] });
  const own = terminal.start({ ...base, command: 'own', argv: [node, fixture, 'env'], env: { ...env, EXTRA: '1' } });
  const usual = run('env');
  for (const [started, extra] of [[usual, undefined], [own, '1']] as const) {
    await finished(started);
    const found = JSON.parse(output(started).match(/ENV(.*)\r\n/)![1]!);
    expect(found).toMatchObject({ KEPT: 'yes', GIT_PAGER: 'cat' });
    expect(found.EXTRA).toBe(extra);
    expect(Object.keys(found)).not.toEqual(expect.arrayContaining(['HUB_TOKEN']));
    expect(found.AGENT_HUB_DATA ?? found.OTHER).toBeUndefined();
    expect(JSON.stringify(found)).not.toContain(token);
  }
});

test('hub token printed in pieces is redacted', async () => {
  const { terminal, run, finished, seen, output } = setup({ secrets: [token] });
  const started = run('pieces', `one ${token.slice(0, 1)}`, token.slice(1, 20), `${token.slice(20)} two ${token} hub`);
  await seen(started, /ready/);
  terminal.write(started.id, 'x');
  await seen(started, /one /);
  terminal.write(started.id, 'x');
  terminal.write(started.id, 'x');
  await finished(started);
  // The start of a token that never came whole is shown.
  expect(output(started)).toMatch(/one \[redacted\] two \[redacted\] hub$/);
});

test('several commands run at once without mixing', async () => {
  const { run, finished, output } = setup();
  const runs = ['a', 'b', 'c', 'd'].map((letter) => ({ letter, ...run('lines', letter.repeat(50), '500') }));
  await Promise.all(runs.map(finished));
  for (const started of runs) {
    const letters = output(started).replaceAll(/\x1b\[[0-9;?]*[a-zA-Z]|\s/g, '');
    expect(letters).toBe(started.letter.repeat(25_000));
  }
});

test('a background command keeps running after others finish, and close stops everything', async () => {
  const { terminal, base, run, seen, finished, latest } = setup();
  const server = terminal.start({ ...base, command: 'serve', argv: [node, fixture, 'tree'], background: true });
  expect(server.background).toBe(true);
  const [, first, second] = await seen(server, /PID(\d+);[^]*PID(\d+);/);
  await finished(run('exit', '0'));
  const other = run('idle');
  const pids = [Number(first), Number(second), pidIn(await seen(other, /PID(\d+);/))];
  expect(pids.map(isAlive)).toEqual([true, true, true]);

  // One that is still starting up.
  const starting = run('idle');
  await terminal.close();
  expect(pids.map(isAlive)).toEqual([false, false, false]);
  for (const { id } of [server, other, starting]) expect(latest(id)).toMatchObject({ status: 'interrupted', exitCode: null });
  expect(codeOf(() => run('idle'))).toBe('conflict');
});

test('typing and resizing reach the command', async () => {
  const { terminal, base, seen, until, finished, output } = setup();
  const size = { cols: 90, rows: 20 };
  const started = terminal.start({ ...base, command: 'keys', argv: [node, fixture, 'keys'], size });
  // Typed before the program is ready for it.
  terminal.write(started.id, 'é');
  await seen(started, /KEY"é";/);
  terminal.write(started.id, 's');
  await seen(started, /SIZE90x20;/);
  terminal.resize(started.id, 70, 25);
  // Sizes and keys travel separately, so a key can arrive first. Each answer is an event, which asks again.
  await until(() => {
    if (output(started).includes('SIZE70x25;')) return true;
    terminal.write(started.id, 's');
    return false;
  });
  // The hub answers the terminal's own start-up question, which must not be shown or typed.
  expect(output(started)).not.toMatch(/\x1b\[c|61c/);

  for (const [cols, rows] of [[0, 10], [10, 0], [1.5, 10], [NaN, 10], [5000, 10]] as const) {
    expect(codeOf(() => terminal.resize(started.id, cols, rows))).toBe('invalid');
  }
  terminal.write(started.id, 'q');
  await finished(started);
  expect(codeOf(() => terminal.write(started.id, 'x'))).toBe('conflict');
  expect(() => terminal.resize(started.id, 70, 25)).not.toThrow();
  expect(codeOf(() => terminal.write('missing', 'x'))).toBe('not_found');
});

test('a command left by a hub that crashed is marked interrupted and not run again', async () => {
  const { ctx, dir, events } = setup();
  addAwaiting(ctx.db, 'old', 'echo again', dir, { status: 'approved' });
  addAwaiting(ctx.db, 'waiting', 'echo later', dir, { status: 'pending' });
  ctx.db.sql.prepare("UPDATE runs SET status = 'running', pid = ? WHERE id = 'old'").run(process.pid);

  const restarted = createTerminal(ctx);
  onTestFinished(() => restarted.close());
  expect(events()).toMatchObject([{ type: 'run.updated', data: { run: { id: 'old', status: 'interrupted', exitCode: null, endedAt: 1_000_000 } } }]);
  expect(codeOf(() => restarted.start({ runId: 'old', shell: 'cmd' }))).toBe('conflict');
  expect(await restarted.stop('old')).toMatchObject({ status: 'interrupted' });
  await expect(restarted.stop('waiting')).rejects.toMatchObject({ code: 'conflict' });
});

test('a missing folder or program gives a clear message and stores nothing', () => {
  const { ctx, terminal, base, dir, events } = setup();
  const missing = join(dir, 'missing');
  const argv = [node, '--version'];
  const start = (change: object) => () => terminal.start({ ...base, command: 'x', argv, ...change });
  expect(start({ cwd: missing })).toThrow(`The folder "${missing}" does not exist.`);
  expect(start({ cwd: 'src' })).toThrow('The folder "src" must be a full path.');
  expect(start({ argv: [`${missing}.exe`] })).toThrow(`"${missing}.exe" does not exist.`);
  expect(start({ argv: ['node'] })).toThrow('"node" must be the full path of an .exe or .com file.');
  expect(start({ argv: [] })).toThrow('must be the full path');
  expect(start({ argv: [node, 'x'.repeat(40_000)] })).toThrow('The command is too long for Windows.');
  expect(start({ argv: [node, 'a\0b'] })).toThrow('null character');
  expect(start({ argv: undefined, shell: 'cmd', cwd: '\\\\localhost\\C$' })).toThrow("cmd can't run in a network folder");
  addAwaiting(ctx.db, 'gone', 'echo x', missing, { status: 'approved' });
  expect(codeOf(() => terminal.start({ runId: 'gone', shell: 'cmd' }))).toBe('invalid');
  expect(events()).toEqual([]);
});

test('a command is not started inside a transaction, which could be undone', () => {
  const { ctx, run, events } = setup();
  expect(() => ctx.db.tx(() => run('idle'))).toThrow('inside a transaction');
  expect(events()).toEqual([]);
});

test('a file Windows refuses to start is reported and recorded', async () => {
  const { dir, terminal, base, latest, output, events } = setup();
  const bad = join(dir, 'bad.exe');
  writeFileSync(bad, 'not a program');
  expect(() => terminal.start({ ...base, command: 'bad', argv: [bad] })).toThrow(`Could not start "${bad}"`);
  const id = (events()[0]!.data.run as Run).id;
  expect(latest(id)).toMatchObject({ status: 'exited', exitCode: null });
  expect(output({ id })).toContain('Could not start');
});

test('a failed save keeps the output for the next try', async () => {
  const { ctx, terminal, run, seen, finished, output } = setup();
  const failed = Promise.withResolvers<void>();
  const log = vi.spyOn(console, 'error').mockImplementation(() => failed.resolve());
  onTestFinished(() => log.mockRestore());
  const started = run('pieces', 'first ', 'second');
  await seen(started, /ready/);
  ctx.db.sql.exec("CREATE TRIGGER fail BEFORE INSERT ON run_output BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  terminal.write(started.id, 'x');
  await failed.promise;
  ctx.db.sql.exec('DROP TRIGGER fail');
  terminal.write(started.id, 'x');
  await finished(started);
  expect(output(started)).toMatch(/first second$/);
});

test('a finished command leaves no thread behind', async () => {
  const { run, finished } = setup();
  const created = new Promise<Worker>((resolve) => process.once('worker', resolve));
  const started = run('exit', '0');
  const ended = new Promise((resolve) => created.then((worker) => worker.once('exit', resolve)));
  await finished(started);
  await ended;
});
