import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, relative, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { afterAll, describe, expect, test } from 'vitest';
import { fakeAdapter, type FakeScript } from '../src/server/adapters/fake.ts';
import {
  cleanEnv,
  findProgram,
  MAX_LINE_LENGTH,
  openProcess,
  runProcess,
  stopTree,
  type ProcessOptions,
} from '../src/server/adapters/process.ts';
import type { TurnEvent, TurnInput, Usage } from '../src/server/adapters/types.ts';

const agent = join(import.meta.dirname, 'fixtures', 'fake-agent.mjs');
// As long as a real one.
const token = `not-a-real-token_${['0123456789', 'qrstuvwxyz', 'ABCDEF'].join('')}`;
const base64 = (text: string | Buffer) => Buffer.from(text).toString('base64');

// One folder for the whole file: the shared helper cleans up per test, which concurrent tests can't use.
const root = mkdtempSync(join(tmpdir(), 'agent-hub-process-'));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

function folder(name: string): string {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  return path;
}

async function run(options: Partial<ProcessOptions>) {
  const lines: string[] = [];
  const result = await runProcess({
    file: process.execPath,
    args: [],
    cwd: root,
    env: process.env,
    timeoutMs: 20_000,
    onLine: (line) => lines.push(line),
    ...options,
  });
  return { ...result, lines };
}

const runAgent = (args: string[], options: Partial<ProcessOptions> = {}) => run({ args: [agent, ...args], ...options });

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function expectGone(pid: number): Promise<void> {
  const deadline = Date.now() + 3000;
  while (isAlive(pid) && Date.now() < deadline) await setTimeout(20);
  expect(isAlive(pid)).toBe(false);
}

/** The file npm writes for a package's command, as made by its cmd-shim 7. */
function npmShim(target: string, flags = ''): string {
  return [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" ${flags} "%dp0%\\${target}" %*`,
    '',
  ].join('\r\n');
}

const trickyArgs = [
  'plain',
  '',
  'two words',
  'key="a value"',
  '"quoted"',
  '" & echo hacked > hacked.txt & "',
  'a & echo hacked > hacked.txt',
  '%PATH% %%',
  '^caret^ !bang!',
  '| < > ( )',
  'C:\\ends in slash\\',
  'back\\"slash',
  'line\nbreak',
  'ünï 日本 🚀',
];

describe.concurrent('stopping', () => {
  test.for(['timeout', 'abort'] as const)('%s stops the whole process tree', async (reason) => {
    const stop = new AbortController();
    let pids: { pid: number; childPid: number } | undefined;
    const result = await runAgent(['tree'], {
      timeoutMs: reason === 'timeout' ? 1500 : 20_000,
      signal: stop.signal,
      onLine(line) {
        pids = JSON.parse(line);
        if (reason === 'abort') stop.abort();
      },
    });
    expect(result).toMatchObject({ timedOut: reason === 'timeout', aborted: reason === 'abort' });
    expect(isAlive(pids!.pid)).toBe(false);
    await expectGone(pids!.childPid);
  });

  test('a run aborted before it starts never starts', async () => {
    const result = await runAgent(['args'], { signal: AbortSignal.abort() });
    expect(result).toEqual({ code: null, stderrTail: '', timedOut: false, aborted: true, lines: [] });
  });

  test('what a program leaves behind has gone when the run settles, also behind a .cmd file and when it holds the output open', async () => {
    const dir = folder('leaves');
    writeFileSync(join(dir, 'agent.cmd'), `@"${process.execPath}" "${agent}" %*\r\n`);
    const results = await Promise.all([runAgent(['orphan']), run({ file: join(dir, 'agent.cmd'), args: ['orphan'] })]);
    for (const result of results) {
      expect(result).toMatchObject({ code: 0, timedOut: false, aborted: false });
      expect(isAlive(JSON.parse(result.lines[0]!).childPid)).toBe(false);
    }
  });

  test('what a program leaves behind may finish within its grace period', async () => {
    const file = join(folder('grace'), 'done.txt');
    const late = `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(file)}, 'x'), 700)`;
    const code = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(late)}], { detached: true, stdio: 'ignore', windowsHide: true }).unref()`;
    expect(await run({ args: ['-e', code] })).toMatchObject({ code: 0 });
    expect(existsSync(file)).toBe(true);
  });

  test('stopTree called twice succeeds twice', async () => {
    const stops: Promise<void>[] = [];
    await runAgent(['tree'], {
      onLine(line) {
        const { pid } = JSON.parse(line);
        stops.push(stopTree(pid), stopTree(pid));
      },
    });
    expect(await Promise.all(stops)).toHaveLength(2);
  });

  test('stopTree refuses a PID that could not be a program we started', async () => {
    for (const pid of [0, -1, 1.5, NaN, process.pid]) await expect(stopTree(pid)).rejects.toThrow('not a process');
  });

  test('an error thrown by onLine stops the program and rejects', async () => {
    let pid = 0;
    const running = runAgent(['tree'], {
      onLine(line) {
        ({ pid } = JSON.parse(line));
        throw new Error('bad line');
      },
    });
    await expect(running).rejects.toThrow('bad line');
    expect(isAlive(pid)).toBe(false);
  });

  test('a very long timeout does not fire at once', async () => {
    expect(await runAgent(['args'], { timeoutMs: 2 ** 40 })).toMatchObject({ code: 0, timedOut: false });
  });
});

describe.concurrent('open input', () => {
  const converse = (args: string[], onLine: (line: string) => void) =>
    openProcess({ file: process.execPath, args, cwd: root, env: process.env, onLine, secrets: [token] });
  const echo = "process.stdin.on('data', (data) => { process.stdout.write(`got ${data}`); process.stderr.write(`err ${data}`); })";

  test('lines go back and forth until the input is closed', async () => {
    const lines: string[] = [];
    const next = (count: number) => expect.poll(() => lines.length, { timeout: 10_000 }).toBe(count);
    const program = await converse(['-e', echo], (line) => lines.push(line));
    program.write('one\n');
    await next(1);
    program.write(`two ${token}\n`);
    await next(2);
    expect(lines).toEqual(['got one', 'got two [redacted]']);
    // It finishes by itself, well within the time it is given.
    await program.stop(20_000);
    expect(await program.exited).toEqual({ code: 0, stderrTail: 'err one\nerr two [redacted]\n', failure: undefined });
    program.write('too late');
    await program.stop();
    expect(isAlive(program.pid)).toBe(false);
  });

  test('a program that exits by itself leaves nothing behind', async () => {
    const lines: string[] = [];
    const program = await converse([agent, 'orphan'], (line) => lines.push(line));
    expect(await program.exited).toMatchObject({ code: 0 });
    expect(isAlive(JSON.parse(lines[0]!).childPid)).toBe(false);
  });

  test('stop ends the whole tree, also when onLine throws or the program ignores its closed input', async () => {
    const start = async (onLine: () => void) => {
      const found = Promise.withResolvers<{ pid: number; childPid: number }>();
      const program = await converse([agent, 'tree'], (line) => (found.resolve(JSON.parse(line)), onLine()));
      return { program, pids: await found.promise };
    };
    const stopped = await start(() => {});
    await Promise.all([stopped.program.stop(100), stopped.program.stop()]);
    const failed = await start(() => { throw new Error('bad line'); });
    expect((await failed.program.exited).failure).toEqual(new Error('bad line'));
    for (const { pids } of [stopped, failed]) await Promise.all([expectGone(pids.pid), expectGone(pids.childPid)]);
    const error = await openProcess({ file: `missing-${token}`, args: [], cwd: root, env: {}, onLine() {}, secrets: [token] }).catch(String);
    expect(error).toBe('Error: "missing-[redacted]" was not found on PATH.');
  });
});

// Not concurrent: a busy test process would read the parts as one chunk.
describe('output in chunks', () => {
  test('JSON line split across chunks arrives whole', async () => {
    const json = Buffer.from('{"text":"né 🚀"}\n');
    const inRocket = json.indexOf(Buffer.from('🚀')) + 2;
    const parts = [json.subarray(0, 4), json.subarray(4, inRocket), json.subarray(inRocket)];
    const { lines } = await runAgent(['chunks', 'stdout', ...parts.map(base64)]);
    expect(lines).toEqual(['{"text":"né 🚀"}']);
  });

  test('CRLF, blank and unterminated lines are passed on', async () => {
    const { lines } = await runAgent(['chunks', 'stdout', ...['one\r', '\ntwo\n\nthr', 'ee'].map(base64)]);
    expect(lines).toEqual(['one', 'two', '', 'three']);
  });

  test('hub token split across chunks is hidden', async () => {
    const parts = [`bad ${token.slice(0, 20)}`, `${token.slice(20)} end`].map(base64);
    const [stderr, stdout] = await Promise.all([
      runAgent(['chunks', 'stderr', ...parts], { secrets: [token] }),
      runAgent(['chunks', 'stdout', ...parts], { secrets: [token] }),
    ]);
    expect(stderr.stderrTail).toBe('bad [redacted] end');
    expect(stdout.lines).toEqual(['bad [redacted] end']);
  });
});

describe.concurrent('output', () => {
  test('a huge line is cut and the next one still arrives', async () => {
    const { lines } = await runAgent(['flood', 'stdout', String(MAX_LINE_LENGTH + 5000), base64('\nnext\n')]);
    expect(lines.map((line) => line.length)).toEqual([MAX_LINE_LENGTH, 4]);
  });

  test('only the last 8 KB of stderr is kept', async () => {
    const { stderrTail } = await runAgent(['flood', 'stderr', '100000', base64('é the end')]);
    expect(Buffer.byteLength(stderrTail)).toBe(8192);
    expect(stderrTail).toMatch(/^x+é the end$/);
  });

  test('stdin arrives whole', async () => {
    const { lines } = await runAgent(['stdin'], { stdin: 'é'.repeat(300_000) + '🚀end' });
    expect(JSON.parse(lines[0]!)).toEqual({ length: 300_005, end: '🚀end' });
  });

  test('a program that exits without reading stdin gives its exit code', async () => {
    const result = await runAgent(['exit', '3'], { stdin: 'x'.repeat(5_000_000) });
    expect(result).toMatchObject({ code: 3, timedOut: false, aborted: false });
  });
});

describe.concurrent('hub tokens are absent from the error text', () => {
  const secrets = ['', token];

  test('when the 8 KB limit cuts through one', async () => {
    // The kept part starts inside the first token, and hiding the later ones makes the text shorter.
    const ending = `${token}${'y'.repeat(7000)}${` ${token}`.repeat(26)}`;
    const { stderrTail } = await runAgent(['flood', 'stderr', '20000', base64(ending)], { secrets });
    expect(stderrTail).toContain('[redacted]');
    for (let i = 0; i + 8 <= token.length; i++) expect(stderrTail).not.toContain(token.slice(i, i + 8));
  });

  test('when the line limit cuts through one', async () => {
    const filler = String(MAX_LINE_LENGTH - 60);
    const { lines } = await runAgent(['flood', 'stdout', filler, base64(` ${token} ${token}\n`)], { secrets });
    expect(lines[0]!.length).toBeLessThanOrEqual(MAX_LINE_LENGTH);
    expect(lines[0]).toContain('[redacted]');
    expect(lines[0]!.slice(-100)).not.toContain(token.slice(0, 8));
  });

  test('when the program cannot be started', async () => {
    const error = await run({ file: `missing-${token}`, args: [token], secrets }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).stack)).not.toContain(token);
  });
});

describe.concurrent('starting', () => {
  test('arguments reach a program unchanged', async () => {
    const { lines } = await runAgent(['args', ...trickyArgs]);
    expect(JSON.parse(lines[0]!).args).toEqual(trickyArgs);
  });

  test('a program that cannot be started gives a readable error', async () => {
    const dir = folder('broken');
    writeFileSync(join(dir, 'broken.exe'), 'not a program');
    writeFileSync(join(dir, 'script.ps1'), '');
    await expect(run({ file: 'no-such-agent' })).rejects.toThrow('"no-such-agent" was not found on PATH.');
    await expect(run({ file: join(dir, 'gone.exe') })).rejects.toThrow('gone.exe" does not exist.');
    await expect(run({ file: join(dir, 'broken.exe') })).rejects.toThrow(/^Could not start ".*broken\.exe"/);
    await expect(run({ file: join(dir, 'script.ps1') })).rejects.toThrow('not a program Windows can start');
    await expect(run({ file: '.\\broken.exe' })).rejects.toThrow('full path');
    await expect(run({ cwd: join(dir, 'gone') })).rejects.toThrow(/^The folder ".*gone" does not exist\.$/);
    await expect(run({ args: ['a\0b'] })).rejects.toThrow('null character');
  });

  test('a bare name is found through PATH and PATHEXT', async () => {
    const [first, second] = [folder('path 1'), folder('path 2')];
    writeFileSync(join(first, 'agent'), 'a Unix script');
    writeFileSync(join(first, 'agent.ps1'), '');
    writeFileSync(join(second, 'agent.cmd'), '');
    writeFileSync(join(second, 'agent.exe'), '');
    const env = { Path: `"${first}"${delimiter}${second}`, PathExt: '.PS1;.CMD;.EXE' };
    expect(findProgram('agent', env)?.toLowerCase()).toBe(join(second, 'agent.cmd').toLowerCase());
    expect(findProgram('agent.exe', env)).toBe(join(second, 'agent.exe'));
    expect(findProgram('agent.ps1', env)).toBeNull();
    expect(findProgram('agent', {})).toBeNull();
    // Relative folders depend on where the hub runs, so they are skipped. This one has a tsc.cmd.
    expect(findProgram('tsc', { PATH: 'node_modules\\.bin' })).toBeNull();
    expect(findProgram('tsc', { PATH: resolve('node_modules\\.bin') })).toMatch(/tsc\.cmd$/i);
  });

  test('a program planted in the working folder is not used', async () => {
    const dir = folder('planted');
    writeFileSync(join(dir, 'planted-agent.cmd'), '@echo hacked');
    const env = { ...process.env, PATH: `.${delimiter}${delimiter}${process.env.PATH}` };
    await expect(run({ file: 'planted-agent', cwd: dir, env })).rejects.toThrow('was not found');
  });

  test('npm shims run their script with arguments unchanged', async () => {
    const dir = folder('npm & shims (x86)');
    const cwd = folder('npm cwd');
    writeFileSync(join(dir, 'agent.cmd'), npmShim(join('..', 'pkg', 'cli.mjs'), '--no-warnings'));
    writeFileSync(join(folder('pkg'), 'cli.mjs'), `process.argv.splice(2, 0, 'args'); await import(${JSON.stringify(`file:///${agent.replaceAll('\\', '/')}`)});`);
    const env = { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` };
    const { lines } = await run({ file: 'agent', args: trickyArgs, cwd, env });
    expect(JSON.parse(lines[0]!)).toEqual({ args: trickyArgs, cwd, flags: ['--no-warnings'] });
    expect(existsSync(join(cwd, 'hacked.txt'))).toBe(false);
  });

  test('an npm shim for an .exe starts it directly', async () => {
    const dir = folder('npm exe');
    const shim = (target: string) => `${npmShim('').split('\r\n').slice(0, 8).join('\r\n')}\r\n"%dp0%\\${target}"   %*\r\n`;
    writeFileSync(join(dir, 'node-shim.cmd'), shim(relative(dir, process.execPath)));
    writeFileSync(join(dir, 'gone.cmd'), shim('gone.exe'));
    const { lines } = await runAgent(['args', ...trickyArgs], { file: join(dir, 'node-shim.cmd') });
    expect(JSON.parse(lines[0]!).args).toEqual(trickyArgs);
    await expect(run({ file: join(dir, 'gone.cmd') })).rejects.toThrow('gone.exe", which does not exist.');
  });

  test('a shim with anything extra in it is treated as any other .cmd file', async () => {
    const file = join(folder('npm changed'), 'agent.cmd');
    writeFileSync(file, `${npmShim('agent.mjs')}@echo extra\r\n`);
    await expect(run({ file, args: ['a & b'] })).rejects.toThrow('safely');
  });

  test('other .cmd files get safe arguments unchanged', async () => {
    const dir = folder('cmd files (x86) & more');
    const file = join(dir, 'agent.cmd');
    writeFileSync(file, `@"${process.execPath}" "${agent}" args %*\r\n@exit /b 7\r\n`);
    const args = ['plain', '--flag', '', 'two words', 'C:\\ends in slash\\', 'a=b,c;d', "it's [ok] {}", 'ünï 日本 🚀'];
    const { lines, code } = await run({ file, args });
    expect(JSON.parse(lines[0]!).args).toEqual(args);
    expect(code).toBe(7);
  });

  test('other .cmd files never get arguments that could run a second command', async () => {
    const dir = folder('unsafe');
    const file = join(dir, 'agent.cmd');
    writeFileSync(file, '@echo started > started.txt\r\n@echo %~1\r\n');
    for (const arg of ['a & b', 'a|b', 'a>b', 'a<b', '"', '%PATH%', 'a^b', 'a!b', '(a)', 'a\nb', 'a\rb', 'x'.repeat(9000)]) {
      const error: unknown = await run({ file, args: ['ok', arg], cwd: dir }).catch((e: unknown) => e);
      expect(String(error)).toMatch(/argument 2 .*safely|too long/);
      expect(String(error)).not.toContain(arg.length > 2 ? arg : '\0');
    }
    expect(existsSync(join(dir, 'started.txt'))).toBe(false);
  });

  test('a .cmd file does not pick up a program planted in the working folder', async () => {
    const dir = folder('cmd planted');
    const file = join(folder('cmd real'), 'agent.cmd');
    writeFileSync(file, '@planted-tool\r\n');
    writeFileSync(join(dir, 'planted-tool.cmd'), '@echo hacked\r\n');
    const env = cleanEnv(process.env, { NoDefaultCurrentDirectoryInExePath: undefined });
    const { lines, code } = await run({ file, cwd: dir, env });
    expect(lines).toEqual([]);
    expect(code).not.toBe(0);
  });

  test('timeout stops the program behind a .cmd file', async () => {
    const file = join(folder('cmd tree'), 'agent.cmd');
    writeFileSync(file, `@"${process.execPath}" "${agent}" tree\r\n`);
    const { lines, timedOut } = await run({ file, timeoutMs: 1500 });
    const { pid, childPid } = JSON.parse(lines[0]!);
    expect(timedOut).toBe(true);
    await Promise.all([expectGone(pid), expectGone(childPid)]);
  });
});

describe('cleanEnv', () => {
  test('removes hub tokens and signs of a parent agent session', () => {
    const base = {
      Path: 'C:\\bin',
      OPENAI_API_KEY: 'k1',
      GEMINI_API_KEY: 'k2',
      CODEX_API_KEY: 'k3',
      CODEX_HOME: 'C:\\codex',
      HUB_TOKEN: 'x',
      Agent_Hub_Data: 'x',
      AI_AGENT: 'x',
      CLAUDECODE: 'x',
      claude_code_session_id: 'x',
      ANTHROPIC_API_KEY: 'x',
      CODEX_THREAD_ID: 'x',
      CODEX_SANDBOX: 'x',
      EMPTY: undefined,
    };
    expect(cleanEnv(base)).toEqual({
      Path: 'C:\\bin',
      OPENAI_API_KEY: 'k1',
      GEMINI_API_KEY: 'k2',
      CODEX_API_KEY: 'k3',
      CODEX_HOME: 'C:\\codex',
    });
    expect(base.HUB_TOKEN).toBe('x');
  });

  test('extra is added last and replaces names that differ only by case', () => {
    const base = { Path: 'old', TEMP: 't', HUB_TOKEN: 'old' };
    expect(cleanEnv(base, { PATH: 'new', HUB_TOKEN: 'new', ANTHROPIC_API_KEY: 'k', temp: undefined })).toEqual({
      PATH: 'new',
      HUB_TOKEN: 'new',
      ANTHROPIC_API_KEY: 'k',
    });
  });
});

describe('fake adapter', () => {
  function setup(script?: FakeScript) {
    const adapter = fakeAdapter(script);
    const events: TurnEvent[] = [];
    const stop = new AbortController();
    const turn = (input: Partial<TurnInput> = {}) =>
      adapter.runTurn({
        agentId: 'a1',
        cwd: root,
        access: 'read',
        prompt: 'go',
        hubUrl: 'http://127.0.0.1:4777',
        token: 't',
        signal: stop.signal,
        onEvent: (event) => events.push(event),
        onPermission: async () => 'reject',
        ...input,
      });
    return { adapter, events, stop, turn };
  }

  test('replies, fails and records each turn', async () => {
    const { adapter, events, turn } = setup([
      { events: [{ type: 'tool', text: 'edit' }], reply: 'done' },
      { fail: { kind: 'quota', error: 'No quota left.' } },
    ]);
    expect(await turn()).toEqual({ ok: true, sessionId: 'fake-session-1' });
    expect(await turn({ sessionId: 's', prompt: 'again' })).toEqual({
      ok: false,
      sessionId: 's',
      error: 'No quota left.',
      kind: 'quota',
    });
    expect(await turn({ sessionId: 's' })).toEqual({ ok: true, sessionId: 's' });
    expect(events).toEqual([
      { type: 'tool', text: 'edit' },
      { type: 'text', text: 'done' },
    ]);
    expect(adapter.turns.map((t) => t.input.prompt)).toEqual(['go', 'again', 'go']);
    expect(adapter.turns[1]!.result).toMatchObject({ ok: false, kind: 'quota' });
  });

  test('a held turn ends when let go', async () => {
    const { adapter, turn } = setup([{ hold: true, reply: 'late' }]);
    const running = turn();
    const started = await adapter.started(1);
    expect(started.result).toBeUndefined();
    started.letGo();
    expect(await running).toMatchObject({ ok: true });
  });

  test('asks for permission and records the answer', async () => {
    const { adapter, turn } = setup([{ ask: { title: 'Run', command: 'npm test' } }]);
    const asked: unknown[] = [];
    await turn({
      onPermission: async (request) => {
        asked.push(request);
        return 'allow_once';
      },
    });
    expect(asked).toEqual([{ title: 'Run', command: 'npm test' }]);
    expect(adapter.turns[0]!.decision).toBe('allow_once');
  });

  test('abort ends a held or asking turn, and one that never began', async () => {
    const { adapter, events, stop, turn } = setup((_, number) => (number === 1 ? { hold: true } : { ask: { title: 'x' } }));
    const both = [turn(), turn({ onPermission: () => new Promise(() => {}) })];
    await adapter.started(2);
    stop.abort();
    for (const result of await Promise.all([...both, turn()])) {
      expect(result).toMatchObject({ ok: false, error: 'The turn was stopped.', kind: 'other' });
    }
    expect(adapter.turns.map((t) => t.aborted)).toEqual([true, true, true]);
    expect(events).toEqual([]);
  });

  test('a script function sees the turn, and its error rejects', async () => {
    const { turn } = setup((input, number) => {
      if (number === 2) throw new Error('crash');
      return { reply: input.agentId };
    });
    await turn();
    await expect(turn()).rejects.toThrow('crash');
  });

  test('records access, emits usage and answers usage()', async () => {
    const usage: Usage = { limits: [{ label: '5 hours', usedPercent: 91, resetsAt: 5000 }], contextUsed: 10 };
    const { adapter, events, turn } = setup([{ events: [{ type: 'usage', usage }] }]);
    await turn({ access: 'write' });
    await turn();
    expect(adapter.turns.map((t) => t.input.access)).toEqual(['write', 'read']);
    expect(events).toEqual([{ type: 'usage', usage }]);
    expect(await adapter.usage()).toBeNull();
    adapter.accountUsage = usage;
    expect(await adapter.usage()).toEqual(usage);
  });

  test('records release calls', async () => {
    const { adapter } = setup();
    await adapter.release('a1');
    expect(adapter.releases).toEqual(['a1']);
  });
});
