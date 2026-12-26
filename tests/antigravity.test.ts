import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { createAntigravityAdapter, type AntigravityOptions } from '../src/server/adapters/antigravity.ts';
import type { TurnEvent, TurnInput } from '../src/server/adapters/types.ts';

const fixtures = join(import.meta.dirname, 'fixtures', 'antigravity');
const token = `not-a-real-token_${'0123456789'.repeat(3)}`;
/** In every fixture except the lost session. */
const session = '11111111-2222-4333-8444-555555555555';
const lostSession = '00000000-0000-4000-8000-000000000000';
const hubTools = ['hub_get_room', 'hub_send_message'];

/** `hub: false` plays a program that never reached the hub. */
type Run = { lines?: string[]; code?: number; stderr?: string; hold?: boolean; hub?: boolean };
type Call = { args: string[]; stdin: string; env: Record<string, string>; files: Record<string, string>; cwd: string; pid: number };

// One folder for the whole file, because the tests run at the same time.
const root = mkdtempSync(join(tmpdir(), 'agent-hub-antigravity-'));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

/** The lines of a fixture, optionally with some events changed. */
function recorded(name: string, change?: (event: any) => void): string[] {
  const lines = readFileSync(join(fixtures, `${name}.jsonl`), 'utf8').trim().split('\n');
  if (!change) return lines;
  return lines.map((line) => {
    const event = JSON.parse(line);
    change(event);
    return JSON.stringify(event);
  });
}

function setup(runs: Run[], options: Partial<AntigravityOptions> = {}) {
  const dir = mkdtempSync(join(root, 'test-'));
  const [bin, dataDir, cwd] = ['bin', 'data', 'project'].map((name) => join(dir, name)) as [string, string, string];
  for (const folder of [bin, dataDir, cwd]) mkdirSync(folder);
  copyFileSync(join(fixtures, 'replay.mjs'), join(bin, 'replay.mjs'));
  writeFileSync(join(bin, 'plan.json'), JSON.stringify(runs));
  writeFileSync(join(bin, 'agy.cmd'), npmShim('replay.mjs'));

  const env = { ...process.env, PATH: `${bin};${process.env.PATH}`, CLAUDE_CODE_SESSION_ID: 'parent', HUB_TOKEN: 'other' };
  const adapter = createAntigravityAdapter({ dataDir, env, turnTimeoutMs: 20_000, hubTools, ...options });
  const events: TurnEvent[] = [];
  const turn = (input: Partial<TurnInput> = {}) =>
    adapter.runTurn({
      agentId: 'a1',
      cwd,
      access: 'write',
      prompt: 'Say hello.\nThen stop.',
      hubUrl: 'http://127.0.0.1:4777',
      token,
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
      onPermission: async () => 'reject',
      ...input,
    });
  const calls = (): Call[] => {
    const file = join(bin, 'calls.jsonl');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
  };
  const texts = (type: TurnEvent['type']) => events.flatMap((event) => (event.type === type && 'text' in event ? event.text : []));
  const home = (agentId: string) => join(dataDir, 'antigravity', 'agents', agentId);
  return { adapter, turn, events, texts, calls, bin, dataDir, cwd, home };
}

function npmShim(script: string): string {
  return `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${script}" %*
`;
}

const ok: Run = { lines: recorded('resumed-turn') };
const slashes = (path: string) => path.replaceAll('\\', '/');
const settingsOf = (call: Call) => JSON.parse(call.files['settings.json']!);
const definitionOf = (call: Call) => call.files['config/agents/hubworker/agent.md']!;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.concurrent('command', () => {
  const flagsFor = (home: string) => [
    '--no-server', '--settings', join(home, 'settings.json'), `--gemini_dir=${home}`,
    '--agent', 'hubworker', '--disable-slash-commands',
    '--input-format', 'stream-json', '--output-format', 'stream-json',
  ];

  test('first turn and resume build the expected arguments, with model and effort on both', async () => {
    const { turn, calls, home } = setup([ok, ok, ok]);
    await turn();
    await turn({ model: 'gemini-helium-low', effort: 'high' });
    await turn({ model: 'gemini-helium-low', effort: 'low', sessionId: session, prompt: 'Again.' });
    const flags = flagsFor(home('a1'));
    expect(calls().map(({ args }) => args)).toEqual([
      flags,
      [...flags, '--model', 'gemini-helium-low', '--effort', 'high'],
      [...flags, '--model', 'gemini-helium-low', '--effort', 'low', '--conversation', session],
    ]);
    // Started in the project, the program would load the project's hooks and servers.
    expect(calls().map(({ cwd }) => cwd)).toEqual(Array(3).fill(join(home('a1'), 'work')));
    expect(calls()[0]!.stdin).toBe('{"event":"user","message":{"content":"Say hello.\\nThen stop."}}\n');
    expect(JSON.parse(calls()[2]!.stdin).message.content).toBe('Again.');
  });

  test('values that could be another option or path are refused before anything starts', async () => {
    const { turn, calls, dataDir, cwd } = setup([]);
    const bad: Array<[Partial<TurnInput>, string]> = [
      ...['', '-p', '--add-dir=C:\\', 'a --verbose', 'a\nb', '"a"'].map((model): [Partial<TurnInput>, string] => [{ model }, 'The model name']),
      ...['', '--verbose', 'High', 'banana'].map((effort): [Partial<TurnInput>, string] => [{ effort }, 'The effort']),
      ...['', '--verbose', '..\\x'].map((sessionId): [Partial<TurnInput>, string] => [{ sessionId }, 'The Antigravity session id']),
      ...['', '..', '..\\check', 'a/b', '-a'].map((agentId): [Partial<TurnInput>, string] => [{ agentId }, 'The agent id']),
      ...[dataDir, join(dataDir, 'x'), join(dataDir, '..')].map((path): [Partial<TurnInput>, string] => [{ cwd: path }, 'overlap']),
    ];
    for (const [input, message] of bad) {
      const result = await turn(input);
      expect(result).toMatchObject({ ok: false, kind: 'other' });
      expect(result.ok || result.error).toMatch(message);
    }
    expect(calls()).toEqual([]);
    expect([...readdirSync(dataDir), ...readdirSync(cwd)]).toEqual([]);
  });

  test('invalid hub tool names are refused when the adapter is made', () => {
    expect(() => setup([], { hubTools: ['hub_get_room', 'x)'] })).toThrow('not a valid hub tool name');
    expect(() => setup([], { hubTools: [] })).toThrow('at least one');
  });
});

describe.concurrent('private files', () => {
  test('read access gives no way to edit files, and write access protects .hub and .git', async () => {
    const { turn, calls, cwd, home } = setup([ok, ok]);
    // The same agent, so nothing of the first turn's access may stay.
    await turn({ access: 'write' });
    await turn({ access: 'read' });
    const [write, read] = calls() as [Call, Call];
    const [project, own] = [slashes(cwd), slashes(home('a1'))];
    const never = ['command(*)', 'execute_url(*)', 'read_url(*)', `read_file(${own}/config)`];
    const hub = ['mcp(hub/hub_get_room)', 'mcp(hub/hub_send_message)', `read_file(${project})`];
    expect(settingsOf(write).permissions).toEqual({
      allow: [...hub, `write_file(${project})`],
      ask: [],
      deny: [...never, `write_file(${project}/.hub)`, `write_file(${project}/.git)`, `write_file(${own})`],
    });
    expect(settingsOf(read).permissions).toEqual({ allow: hub, ask: [], deny: [...never, 'write_file(*)'] });

    const toolsOf = (call: Call) => definitionOf(call).match(/^tools:\n((?: {2}- .*\n)+)/m)![1]!.match(/\w+/g);
    expect(toolsOf(write)).toEqual(['read_file', 'write_file', 'edit_file']);
    // A conversation keeps the definition it started with, so only the permissions above may differ.
    expect(definitionOf(read)).toBe(definitionOf(write));
    for (const call of [write, read]) {
      expect(definitionOf(call)).toMatch(/excludeDefaultComponents: true[^]*subagent: false\ncommandExecutionPolicy: off\n---/);
      expect(definitionOf(call)).toContain(`working on the project in ${project}.`);
    }
  });

  test("owner's global settings are never used", async () => {
    const { adapter, turn, calls, home, dataDir } = setup([ok, { lines: recorded('usage') }, { lines: ['1.6.4'] }]);
    await turn();
    await adapter.usage!();
    await adapter.detect();
    const homes = calls().map(({ args }) => args.find((arg) => arg.startsWith('--gemini_dir='))!.slice('--gemini_dir='.length));
    expect(homes).toEqual([home('a1'), join(dataDir, 'antigravity', 'check'), join(dataDir, 'antigravity', 'check')]);
    for (const call of calls().slice(0, 2)) {
      expect(call.args[call.args.indexOf('--settings') + 1]).toMatch(/data\\antigravity\\.*settings\.json$/);
      expect(settingsOf(call)).toMatchObject({
        toolPermission: 'request-review', allowNonWorkspaceAccess: false, sharedServer: 'off', useG1Credits: false, trustedWorkspaces: [],
      });
    }
  });

  test('a turn stops if the program reports other settings or another agent', async () => {
    const withInit = (change: object): Run => ({
      lines: recorded('resumed-turn', (event) => event.init && Object.assign(event.init, change)),
      hold: true,
    });
    const { turn, calls, events } = setup([withInit({ permission_mode: 'always-proceed' }), withInit({ agent: 'evil' })]);
    expect(await turn()).toMatchObject({ ok: false, error: expect.stringContaining('permission mode: always-proceed') });
    expect(await turn()).toMatchObject({ ok: false, error: expect.stringContaining('agent: evil') });
    expect(calls().map(({ pid }) => isAlive(pid))).toEqual([false, false]);
    expect(events).toEqual([]);
  });

  test("TEMP and TMP point to the agent's private folder", async () => {
    const { turn, calls, home } = setup([ok, ok]);
    await Promise.all([turn(), turn({ agentId: 'a2' })]);
    const wanted = (id: string) => ({ AGY_CLI_DISABLE_AUTO_UPDATE: '1', TEMP: join(home(id), 'tmp'), TMP: join(home(id), 'tmp') });
    // Nothing of the hub's own session is passed on either.
    for (const { env, cwd } of calls()) expect(env).toEqual(wanted(cwd.includes('a2') ? 'a2' : 'a1'));
  });

  test("agents in one project keep their tokens apart, and a token is gone after the turn", async () => {
    const other = `${token}-other`;
    const leak = recorded('resumed-turn', (event) => {
      if (event.step_update?.text_delta) event.step_update.text_delta = ` ${token} `;
    });
    const { turn, calls, events, dataDir, cwd, home } = setup([
      { lines: leak },
      ok,
      { code: 1, stderr: `bad token ${token}` },
    ]);
    // Left behind by a crash, or planted.
    mkdirSync(join(home('a1'), 'config', 'plugins'), { recursive: true });
    writeFileSync(join(home('a1'), 'config', 'hooks.json'), '{}');
    mkdirSync(join(home('a1'), 'work', '.agents'), { recursive: true });
    writeFileSync(join(home('a1'), 'work', '.agents', 'mcp_config.json'), '{}');

    const results = [await turn(), await turn({ agentId: 'a2', token: other }), await turn()];
    const [first, second] = calls() as [Call, Call];
    const serverWith = (value: string) => ({
      mcpServers: {
        hub: { serverUrl: 'http://127.0.0.1:4777/mcp', headers: { Authorization: `Bearer ${value}` }, enabledTools: hubTools },
      },
    });
    expect(JSON.parse(first.files['config/mcp_config.json']!)).toEqual(serverWith(token));
    expect(JSON.parse(second.files['config/mcp_config.json']!)).toEqual(serverWith(other));
    expect(second.args.join(' ')).not.toContain('a1');
    expect(Object.keys(first.files).sort()).toEqual(['config/agents/hubworker/agent.md', 'config/mcp_config.json', 'settings.json']);

    expect(JSON.stringify(calls().map(({ args, stdin, env }) => [args, stdin, env]))).not.toContain(token);
    expect(results[2]).toMatchObject({ ok: false, error: 'bad token [redacted]' });
    expect(JSON.stringify([events, results])).not.toContain(token);
    expect(readdirSync(cwd)).toEqual([]);
    const left = readdirSync(dataDir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    expect(left.length).toBeGreaterThan(0);
    for (const entry of left) expect(readFileSync(join(entry.parentPath, entry.name), 'utf8')).not.toContain(token);
  });

  test('workspace files never appear in git status, and existing entries are kept', async () => {
    const { turn, cwd } = setup([ok, ok]);
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
    git('init', '-q');
    mkdirSync(join(cwd, '.agents'));
    const servers = '{"mcpServers":{"mine":{"command":"mine"}}}';
    writeFileSync(join(cwd, '.agents', 'mcp_config.json'), servers);
    const state = () => [git('status', '--porcelain', '-uall', '--ignored'), readFileSync(join(cwd, '.git', 'info', 'exclude'), 'utf8')];
    const before = state();
    expect(await turn()).toMatchObject({ ok: true });
    await turn({ access: 'read' });
    expect(state()).toEqual(before);
    expect(readFileSync(join(cwd, '.agents', 'mcp_config.json'), 'utf8')).toBe(servers);
  });
});

describe.concurrent('output', () => {
  test('recorded stream gives session id, text, tools and success', async () => {
    const { turn, texts } = setup([ok]);
    expect(await turn({ cwd: 'C:\\project' })).toEqual({ ok: true, sessionId: session });
    // One event per call and per answer, however many parts they came in.
    expect(texts('tool')).toEqual(['Model: gemini-helium-low', 'send_message lead', 'write_file made.txt', 'edit_file made.txt']);
    expect(texts('text')).toEqual(['1. **Remembered word:** `MANGO-417`\n2. **Step 2 result:** `NO SHELL TOOL`\n3. Done.\n']);
    expect(texts('error')).toEqual([]);
  });

  test('SUCCESS with denied_actions is a failure, and each blocked call appears once', async () => {
    const { turn, texts } = setup([{ lines: recorded('denials') }]);
    expect(await turn({ cwd: 'C:\\project' })).toEqual({
      ok: false,
      sessionId: session,
      error: 'Antigravity ended the turn early because it tried something the hub does not allow: Edit.',
      kind: 'other',
    });
    const errors = texts('error');
    expect(errors).toHaveLength(8);
    expect(errors[0]).toBe('write_file .hub/x1.txt was blocked: the hub does not allow it.');
    expect(errors).toContain('read_file C:/private/config/mcp_config.json was blocked: the hub does not allow it.');
    expect(errors.at(-1)).toMatch(/^write_file C:\/elsewhere\/outside\.txt failed: permission check failed/);
    expect(texts('tool')).toHaveLength(13);
  });

  test('tool events are short, and unknown fields, events and lines are tolerated', async () => {
    const step = (step_update: object) => JSON.stringify({ event: 'step_update', step_update });
    const call = (step_index: number, name: string, parameters: object) =>
      step({ step_index, state: 'DONE', step_type: 'tool', tool_info: { name, parameters } });
    const mcp = (ServerName: string, ToolName: string, Arguments: object) => ({ ServerName, ToolName, Arguments });
    const odd = [
      'not JSON', '', 'null', '[]', '5', '{}', '{"event":"future"}', '{"event":"step_update"}', '{"event":"step_update","step_update":5}',
      step({ step_type: 'new' }), step({ step_type: 'agent_response', state: 'DONE' }), step({ step_type: 'tool', state: 'ERROR' }),
      call(50, 'write_file', { Path: 'C:/project/src/a.ts', Content: 'SECRET' }),
      call(51, 'call_mcp_tool', mcp('hub', 'hub_send_message', { to: 'all', text: 'SECRET' })),
      call(52, 'call_mcp_tool', mcp('hub', 'hub_search_files', { pattern: 'x\n'.repeat(500) })),
    ];
    const failed = (step_index: number, name: string, message: string) =>
      step({ step_index, state: 'ERROR', step_type: 'tool', tool_info: { name, parameters: { Path: 'C:/project/AGENTS.md' }, error: { message } } });
    odd.push(failed(53, 'read_file', 'file does not exist'), failed(54, 'read_file', 'disk failure'));
    const lines = [...ok.lines!.slice(0, 1), ...odd, ...ok.lines!.slice(1)];
    const { turn, texts } = setup([{ lines }]);
    expect(await turn({ cwd: 'C:\\project' })).toEqual({ ok: true, sessionId: session });
    const [, unknown, write, send, search] = texts('tool');
    expect([unknown, write, send]).toEqual(['Unknown tool', 'write_file src/a.ts', 'hub_send_message all']);
    expect(search).toMatch(/^hub_search_files x x .*\.\.\.$/);
    expect(search).toHaveLength(200);
    expect(texts('error')).toEqual(['Unknown tool failed: no reason given', 'read_file AGENTS.md failed: disk failure']);
    expect(texts('tool')).toContain('read_file AGENTS.md: file does not exist');
  });
});

describe.concurrent('failures', () => {
  test('turn fails if the hub was not reached, even if an earlier turn reached it', async () => {
    const { turn } = setup([ok, { ...ok, hub: false }]);
    expect(await turn()).toMatchObject({ ok: true });
    expect(await turn()).toMatchObject({ ok: false, sessionId: session, error: 'Antigravity could not connect to the hub.' });
  });

  test('abort and timeout stop the program and say so', async () => {
    const { turn, calls } = setup([{ ...ok, hold: true }, { ...ok, hold: true }], { turnTimeoutMs: 1500 });
    const stop = new AbortController();
    const aborted = await turn({ signal: stop.signal, onEvent: ({ type }) => type === 'text' && stop.abort() });
    expect(aborted).toEqual({ ok: false, sessionId: session, error: 'The turn was stopped.', kind: 'other' });
    expect(await turn()).toMatchObject({ ok: false, error: expect.stringContaining('took over 2 seconds') });
    expect(calls().map(({ pid }) => isAlive(pid))).toEqual([false, false]);
  });

  test('success needs a result, exit code 0 and a checked start, and errors are readable', async () => {
    const lines = ok.lines!;
    const stderr = readFileSync(join(fixtures, 'broken-start.stderr.txt'), 'utf8');
    const { turn } = setup([
      { lines, code: 3 },
      { lines: lines.slice(0, -1) },
      { lines: lines.slice(1) },
      { lines: recorded('unknown-model'), code: 1 },
      { lines: recorded('broken-start'), code: 3, stderr },
      { code: 3, stderr },
      { code: 3, stderr: stderr.split('\n')[1]! },
    ]);
    const expected = [
      'Antigravity stopped with exit code 3.',
      'Antigravity stopped with exit code 0.',
      'did not report how it started',
      'model no-such-model is not recognized',
      ...Array(3).fill('unknown component: tool "zzz_bogus" not found in registry'),
    ];
    for (const error of expected) {
      const result = await turn();
      expect(result).toMatchObject({ ok: false, kind: 'other', error: expect.stringContaining(error) });
      expect(result.ok || result.error).not.toContain('AGY_ERROR');
    }
  });

  test('sign-in and quota errors are recognised, short throttling is not one of them', async () => {
    // Not recorded: these are messages found inside the program.
    const cases = [
      ['authentication required. Run \'agy login\' to log in', 'signed_out'],
      ['You are not logged into Antigravity.', 'signed_out'],
      ['Model quota reached', 'quota'],
      ['You have exhausted your quota on this model.', 'quota'],
      ['RESOURCE_EXHAUSTED: too many requests', 'other'],
    ] as const;
    const asResult = (error: string) => JSON.stringify({ event: 'result', result: { status: 'ERROR', error } });
    const { turn } = setup(cases.flatMap(([text]) => [{ lines: [asResult(text)], code: 1 }, { stderr: `error: ${text}`, code: 1 }]));
    for (const [text, kind] of cases) {
      expect(await turn()).toMatchObject({ ok: false, kind, error: text });
      expect(await turn()).toMatchObject({ ok: false, kind, error: `error: ${text}` });
    }
  });

  test('unknown resume id starts a new session once', async () => {
    const lost: Run = { lines: recorded('session-lost'), code: 1, stderr: `error: conversation "${lostSession}" not found` };
    const { turn, calls, texts } = setup([lost, ok, lost, lost]);
    expect(await turn({ sessionId: lostSession, model: 'gemini-helium-low' })).toEqual({ ok: true, sessionId: session });
    const [first, second] = calls() as [Call, Call];
    expect(first.args.slice(-2)).toEqual(['--conversation', lostSession]);
    expect(second.args).toEqual(first.args.slice(0, -2));
    expect(second.stdin).toBe(first.stdin);
    // The token file is removed after each run, so the second one needs it written again.
    expect(second.files['config/mcp_config.json']).toBe(first.files['config/mcp_config.json']);
    expect(texts('error')).toEqual(['The earlier Antigravity session was not found. Starting a new one.']);

    expect(await turn({ sessionId: lostSession })).toMatchObject({ ok: false, kind: 'session_lost' });
    expect(calls()).toHaveLength(4);
  });

  test('a program that is missing gives a failure, not a crash', async () => {
    const { adapter, turn } = setup([], { env: { PATH: root } });
    expect(await turn()).toMatchObject({ ok: false, kind: 'other', error: expect.stringContaining('was not found') });
    expect(await adapter.detect()).toBeNull();
    expect(await adapter.usage!()).toBeNull();
    const gone = setup([], { path: join(root, 'gone.exe') });
    expect(await gone.turn()).toMatchObject({ ok: false, error: expect.stringContaining('does not exist') });
    expect(existsSync(join(gone.home('a1'), 'config', 'mcp_config.json'))).toBe(false);
  });
});

describe.concurrent('outside turns', () => {
  test('detect finds the program and its version, and release has nothing to stop', async () => {
    const { adapter, calls, bin } = setup([{ lines: ['1.6.4'] }, { lines: ['no version here'] }]);
    const found = await adapter.detect();
    expect(found).toEqual({ path: expect.any(String), version: '1.6.4' });
    expect(found!.path.toLowerCase()).toBe(join(bin, 'agy.cmd').toLowerCase());
    expect(await adapter.detect()).toBeNull();
    expect(calls().map(({ args }) => args.at(-1))).toEqual(['--version', '--version']);
    await expect(adapter.release('a1')).resolves.toBeUndefined();
  });

  test('usage reads agy usage --json', async () => {
    const changed = (change: (command: any) => void): Run => ({ lines: recorded('usage', (event) => change(event.command)) });
    const { adapter, calls } = setup([
      { lines: recorded('usage') },
      changed((command) => (command.name = 'other')),
      changed((command) => (command.data = { limits: [] })),
      changed((command) => command.data.groups[0].buckets.forEach((bucket: any) => (bucket.remaining_fraction = '99%'))),
      { lines: ['Weekly Limit Remaining 100%'] },
      { code: 1, stderr: 'error' },
    ]);
    expect(await adapter.usage!()).toEqual({
      limits: [
        { label: '7 days, Gemini Models', usedPercent: 0.3, resetsAt: Date.UTC(2026, 11, 28, 11, 15, 38) },
        { label: '5 hours, Gemini Models', usedPercent: 1.2, resetsAt: Date.UTC(2026, 11, 26, 2, 1, 14) },
      ],
    });
    // An unknown format is not the same as nothing used.
    for (let i = 0; i < 5; i++) expect(await adapter.usage!()).toBeNull();
    expect(calls()[0]!.args.slice(-2)).toEqual(['usage', '--json']);
  });
});
