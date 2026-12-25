import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { createClaudeAdapter, type ClaudeOptions } from '../src/server/adapters/claude.ts';
import type { TurnEvent, TurnInput } from '../src/server/adapters/types.ts';

const fixtures = join(import.meta.dirname, 'fixtures', 'claude');
const token = `not-a-real-token_${'0123456789'.repeat(3)}`;
/** In every fixture. */
const session = '11111111-2222-4333-8444-555555555555';
const hubTools = ['hub_get_room', 'hub_send_message'];

type Run = { lines?: string[]; code?: number; stderr?: string; hold?: boolean };
type Call = { args: string[]; stdin: string; env: Record<string, string>; cwd: string; pid: number };

// One folder for the whole file, because the tests run at the same time.
const root = mkdtempSync(join(tmpdir(), 'agent-hub-claude-'));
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

/** Installs the fake program as npm would, so it starts without a shell. */
function setup(runs: Run[], options: Partial<ClaudeOptions> = {}) {
  const dir = mkdtempSync(join(root, 'test-'));
  const [bin, dataDir, cwd] = ['bin', 'data', 'project'].map((name) => join(dir, name)) as [string, string, string];
  for (const folder of [bin, dataDir, cwd]) mkdirSync(folder);
  copyFileSync(join(fixtures, 'replay.mjs'), join(bin, 'replay.mjs'));
  writeFileSync(join(bin, 'plan.json'), JSON.stringify(runs));
  writeFileSync(join(bin, 'claude.cmd'), npmShim('replay.mjs'));

  const env = { ...process.env, PATH: `${bin};${process.env.PATH}`, CLAUDE_CODE_SESSION_ID: 'parent', ANTHROPIC_API_KEY: 'k' };
  const adapter = createClaudeAdapter({ dataDir, env, turnTimeoutMs: 20_000, hubTools, ...options });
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
  return { adapter, turn, events, texts, calls, bin, dataDir, cwd };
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

const valueOf = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
const ok: Run = { lines: recorded('first-turn') };

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.concurrent('command', () => {
  const mcpConfig =
    '{"mcpServers":{"hub":{"type":"http","url":"http://127.0.0.1:4777/mcp","headers":{"Authorization":"Bearer ${HUB_TOKEN}"}}}}';
  const flags = [
    '-p', '--output-format', 'stream-json', '--verbose', '--restricted',
    '--tools', 'Read,Edit,Write,Glob,Grep',
    '--permission-mode', 'acceptEdits', '--permission-prompts', 'none',
    '--mcp-config', mcpConfig, '--strict-mcp-config',
    '--allowedTools', 'mcp__hub__hub_get_room', 'mcp__hub__hub_send_message',
    '--disallowedTools', 'Edit(/.hub/**)',
  ];

  test('first turn and resume build the expected arguments', async () => {
    const { turn, calls, cwd } = setup([ok, { lines: recorded('resume') }]);
    await turn();
    await turn({ sessionId: session, prompt: 'Again.' });
    expect(calls().map(({ args }) => args)).toEqual([flags, [...flags, '--resume', session]]);
    expect(calls()).toMatchObject([{ stdin: 'Say hello.\nThen stop.', cwd }, { stdin: 'Again.', cwd }]);
  });

  test('model and effort are passed on first turn and resume alike', async () => {
    const { turn, calls } = setup([ok, ok]);
    await turn({ model: 'claude-sonnet-5-6', effort: 'high' });
    await turn({ model: 'sonnet[1m]', sessionId: session });
    expect(calls().map(({ args }) => args)).toEqual([
      [...flags, '--model', 'claude-sonnet-5-6', '--effort', 'high'],
      [...flags, '--model', 'sonnet[1m]', '--resume', session],
    ]);
  });

  test('model, effort and session values that could be another option are refused before anything starts', async () => {
    const { turn, calls } = setup([]);
    const bad: Array<[Partial<TurnInput>, string]> = [
      ...['', '-p', '--add-dir=C:\\', 'opus --verbose', 'a\nb', '"opus"', 'opus[2m]'].map(
        (model): [Partial<TurnInput>, string] => [{ model }, 'The model name'],
      ),
      ...['', '--verbose', 'High', 'banana', 'ultracode'].map((effort): [Partial<TurnInput>, string] => [{ effort }, 'The effort']),
      ...['', '--verbose', '..\\other.jsonl'].map((sessionId): [Partial<TurnInput>, string] => [{ sessionId }, 'The Claude session id']),
    ];
    for (const [input, message] of bad) {
      const result = await turn(input);
      expect(result).toMatchObject({ ok: false, kind: 'other' });
      expect(result.ok || result.error).toMatch(message);
    }
    expect(calls()).toEqual([]);
  });

  test('read access starts the agent with no way to edit files', async () => {
    const readOnly = recorded('first-turn', (event) => {
      if (event.tools) event.tools = ['Glob', 'Grep', 'Read', 'mcp__hub__hub_send_message'];
    });
    const { turn, calls } = setup([{ lines: readOnly }, ok]);
    expect(await turn({ access: 'read' })).toMatchObject({ ok: true });
    expect(valueOf(calls()[0]!.args, '--tools')).toBe('Read,Glob,Grep');
    expect(calls()[0]!.args.join(' ')).not.toMatch(/\b(Write|Edit)\b/);
    // The second run reports Edit and Write although they weren't requested.
    expect(await turn({ access: 'read' })).toMatchObject({ ok: false, error: expect.stringContaining('Edit, Write') });
  });

  test('hub token is only in the environment, never in arguments, files, events or errors', async () => {
    const leak = recorded('first-turn', (event) => {
      if (event.message) event.message.content = [{ type: 'text', text: `token ${token}` }];
    });
    const { turn, calls, events, dataDir, cwd } = setup([
      { lines: leak },
      { lines: leak.slice(0, 3), code: 1, stderr: `bad token ${token}` },
    ]);
    const results = [await turn(), await turn()];
    expect(calls()[0]!.env).toEqual({
      HUB_TOKEN: token,
      CLAUDE_CODE_DISABLE_ARTIFACT: '1',
      CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: '1',
      CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: '1',
    });
    expect(JSON.stringify(calls().map(({ args, stdin }) => [args, stdin]))).not.toContain(token);
    expect(results[1]).toMatchObject({ ok: false, error: 'bad token [redacted]' });
    expect(JSON.stringify([events, results])).not.toContain(token);
    expect([...readdirSync(dataDir), ...readdirSync(cwd)]).toEqual([]);
  });

  test('invalid hub tool names are refused when the adapter is made', () => {
    expect(() => setup([], { hubTools: ['hub_get_room', '--verbose'] })).toThrow('not a valid hub tool name');
    expect(() => setup([], { hubTools: [] })).toThrow('at least one');
  });
});

describe.concurrent('output', () => {
  test('recorded stream gives session id, text and success', async () => {
    const { turn, texts } = setup([ok]);
    expect(await turn()).toEqual({ ok: true, sessionId: session });
    expect(texts('tool')).toEqual(['Model: claude-haiku-5-5', 'hub_send_message codex']);
    expect(texts('text')).toEqual([expect.stringMatching(/^Message sent to `codex`/)]);
    expect(texts('error')).toEqual([]);
  });

  test('tool events are short and never hold file contents', async () => {
    const { turn, texts } = setup([{ lines: recorded('edits') }]);
    await turn();
    const tools = texts('tool');
    expect(tools).toContain('Write C:/elsewhere/outside-claude.txt');
    expect(tools.join()).not.toMatch(/\b(one|two|out)\b/);
  });

  test('paths inside the project are shown from its folder, and long inputs are cut', async () => {
    const { turn, texts, cwd } = setup([]);
    const call = (name: string, input: object) =>
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: name, name, input }] } });
    const lines = [
      ...recorded('first-turn').slice(0, 2),
      call('Write', { file_path: join(cwd, 'src', 'a.ts'), content: 'SECRET' }),
      call('Grep', { pattern: 'x\n'.repeat(500), path: cwd }),
      call('mcp__hub__hub_send_message', { to: 'all', text: 'SECRET' }),
    ];
    writeFileSync(join(cwd, '..', 'bin', 'plan.json'), JSON.stringify([{ lines }]));
    await turn();
    const [, write, grep, send] = texts('tool');
    expect(write).toBe('Write src/a.ts');
    expect(grep).toMatch(/^Grep x x .*\.\.\.$/);
    expect(grep).toHaveLength(200);
    expect(send).toBe('hub_send_message all');
  });

  test('blocked and failed tool calls appear once each as error events', async () => {
    const { turn, texts } = setup([{ lines: recorded('edits') }, { lines: recorded('hub-folder') }]);
    await turn();
    expect(texts('error')).toEqual([
      'Write C:/elsewhere/outside-claude.txt was blocked: --restricted: path outside the working directory',
      expect.stringMatching(/^Write C:\\project\\.claude\\settings.local.json was blocked: no approval surface/),
      'Read C:/elsewhere/package.json was blocked: --restricted: path outside the working directory',
    ]);
    await turn();
    expect(texts('error')).toHaveLength(8);
    expect(texts('error').at(-1)).toBe(
      'Edit C:\\project\\.hub\\turn.json failed: File is in a directory that is denied by your permission settings.',
    );
  });

  test('usage limits are read from recorded output', async () => {
    const { turn, events } = setup([ok]);
    await turn();
    expect(events.filter(({ type }) => type === 'usage')).toEqual([
      {
        type: 'usage',
        usage: {
          limits: [
            { label: '5 hours', usedPercent: 21, resetsAt: 1_798_243_200_000 },
            { label: '7 days', usedPercent: 23, resetsAt: 1_798_412_400_000 },
          ],
        },
      },
    ]);
  });

  test('missing and unknown fields, events and lines are tolerated', async () => {
    const odd = [
      'not JSON', '', 'null', '[]', '5', '{}',
      '{"type":"future_event","message":5}',
      '{"type":"system"}',
      '{"type":"assistant"}',
      '{"type":"assistant","message":{"content":"text"}}',
      '{"type":"assistant","message":{"content":[null,{"type":"new"},{"type":"tool_use"}]}}',
      '{"type":"user","message":{"content":"text"}}',
      '{"type":"user","message":{"content":[{"type":"tool_result","is_error":true}]}}',
      '{"type":"rate_limit_event"}',
      '{"type":"rate_limit_event","rate_limit_info":{"unifiedWindows":{"five_hour":{},"new_window":{"utilization":0.07}}}}',
    ];
    const lines = recorded('first-turn');
    const { turn, events } = setup([{ lines: [...lines.slice(0, 2), ...odd, ...lines.slice(2)] }]);
    expect(await turn()).toEqual({ ok: true, sessionId: session });
    expect(events).toContainEqual({ type: 'tool', text: 'Unknown tool' });
    const usage = { limits: [{ label: 'new window', usedPercent: 7, resetsAt: null }] };
    expect(events.filter(({ type }) => type === 'usage')[0]).toEqual({ type: 'usage', usage });
  });
});

describe.concurrent('stopping', () => {
  const withInit = (change: (init: any) => void): Run => ({
    lines: recorded('first-turn', (event) => {
      if (event.subtype === 'init') change(event);
    }),
    hold: true,
  });

  test('turn stops if the hub is not connected or an unrequested tool appears', async () => {
    const { turn, events, calls } = setup([
      { lines: recorded('hub-down'), hold: true },
      withInit((init) => (init.mcp_servers = [])),
      withInit((init) => init.tools.push('Bash')),
      withInit((init) => init.tools.push('mcp__other__tool')),
      withInit((init) => delete init.tools),
    ]);
    const errors: string[] = [];
    for (let i = 0; i < 5; i++) {
      const result = await turn();
      expect(result).toMatchObject({ ok: false, kind: 'other' });
      errors.push(result.ok ? '' : result.error);
    }
    expect(errors).toEqual([
      'Claude Code could not connect to the hub (status: failed).',
      'Claude Code could not connect to the hub (status: missing).',
      'Claude Code started with tools the hub did not allow: Bash.',
      'Claude Code started with tools the hub did not allow: mcp__other__tool.',
      'Claude Code did not list its tools.',
    ]);
    expect(calls().map(({ pid }) => isAlive(pid))).toEqual([false, false, false, false, false]);
    // Nothing after the bad start is passed on.
    expect(events).toEqual([]);
  });

  test('the tool Claude Code always adds does not stop the turn', async () => {
    const run = withInit((init) => init.tools.push('EndConversation'));
    const { turn } = setup([{ ...run, hold: false }]);
    expect(await turn()).toMatchObject({ ok: true });
  });

  test('abort and timeout stop the program and say so', async () => {
    const { turn, calls } = setup([{ ...ok, hold: true }, { ...ok, hold: true }], { turnTimeoutMs: 1500 });
    const stop = new AbortController();
    const aborted = await turn({ signal: stop.signal, onEvent: ({ type }) => type === 'text' && stop.abort() });
    expect(aborted).toEqual({ ok: false, sessionId: session, error: 'The turn was stopped.', kind: 'other' });
    const late = await turn();
    expect(late).toMatchObject({ ok: false, sessionId: session, error: expect.stringContaining('took over 2 seconds') });
    expect(calls().map(({ pid }) => isAlive(pid))).toEqual([false, false]);
  });
});

describe.concurrent('failures', () => {
  test('error stream gives ok: false with a readable reason', async () => {
    const { turn, texts } = setup([
      { lines: recorded('unknown-model'), code: 1 },
      { lines: recorded('unknown-model'), code: 1 },
      { lines: recorded('throttled'), code: 1 },
    ]);
    const missing = '"no-such-model" does not exist, or this Claude account can\'t use it.';
    expect(await turn({ model: 'no-such-model' })).toEqual({
      ok: false, sessionId: session, error: `The model ${missing}`, kind: 'other',
    });
    expect(await turn()).toMatchObject({ error: `The model ${missing}` });
    expect(await turn()).toMatchObject({ kind: 'other', error: expect.stringContaining('Request rejected (429)') });
    expect(texts('text')).toEqual([]);
  });

  test('is_error true with subtype success is a failure', async () => {
    const lines = recorded('first-turn', (event) => {
      if (event.type === 'result') Object.assign(event, { is_error: true, result: 'It broke.' });
    });
    expect(lines.at(-1)).toContain('"subtype":"success"');
    const { turn } = setup([{ lines, code: 0 }]);
    expect(await turn()).toEqual({ ok: false, sessionId: session, error: 'It broke.', kind: 'other' });
  });

  test('success needs a result, exit code 0 and a checked start', async () => {
    const lines = recorded('first-turn');
    const { turn } = setup([
      { lines, code: 3 },
      { lines: lines.slice(0, -1) },
      { lines: lines.filter((line) => !line.includes('"init"')) },
      { code: 1, stderr: 'Something\nwent wrong' },
    ]);
    expect(await turn()).toMatchObject({ ok: false, error: 'Claude Code stopped with exit code 3.' });
    expect(await turn()).toMatchObject({ ok: false, error: 'Claude Code stopped with exit code 0.' });
    expect(await turn()).toMatchObject({ ok: false, error: expect.stringContaining('did not report which tools') });
    expect(await turn()).toEqual({ ok: false, sessionId: undefined, error: 'Something\nwent wrong', kind: 'other' });
  });

  test('sign-in and quota errors are recognised', async () => {
    const cases = [
      ['signed-out', 'signed_out', 'Not logged in'],
      ['sign-in-expired', 'signed_out', 'Failed to authenticate'],
      ['usage-limit', 'quota', "You've hit your limit"],
      ['no-credit', 'quota', 'Credit balance is too low'],
    ] as const;
    const codeless = (name: string) =>
      recorded(name, (event) => {
        delete event.error;
        delete event.api_error;
      });
    // An unknown limit text still counts as a limit when the error name says so.
    const reworded = recorded('usage-limit', (event) => {
      delete event.api_error;
      if (event.type === 'result') event.result = 'New wording.';
    });
    const { turn, events } = setup([
      ...cases.map(([name]) => ({ lines: recorded(name), code: 1 })),
      ...cases.map(([name]) => ({ lines: codeless(name), code: 1 })),
      { lines: reworded, code: 1 },
    ]);
    for (const [, kind, text] of [...cases, ...cases]) {
      expect(await turn()).toMatchObject({ ok: false, kind, error: expect.stringContaining(text) });
    }
    expect(await turn()).toMatchObject({ ok: false, kind: 'quota', error: 'New wording.' });
    // A used-up window still reports when it resets.
    expect(events).toContainEqual({
      type: 'usage',
      usage: { limits: [expect.objectContaining({ label: '5 hours', usedPercent: 100 }), expect.anything()] },
    });
  });

  test('unknown resume id starts a new session once', async () => {
    const lost: Run = { lines: recorded('session-lost'), code: 1, stderr: 'No conversation found' };
    const { turn, calls, texts } = setup([lost, ok, lost, lost]);
    const old = '00000000-0000-4000-8000-000000000000';
    expect(await turn({ sessionId: old, model: 'haiku' })).toEqual({ ok: true, sessionId: session });
    const [first, second] = calls();
    expect(first!.args.slice(-2)).toEqual(['--resume', old]);
    expect(second!.args).toEqual(first!.args.slice(0, -2));
    expect(second!.stdin).toBe(first!.stdin);
    expect(texts('error')).toEqual(['The earlier Claude session was not found. Starting a new one.']);

    expect(await turn({ sessionId: old })).toMatchObject({ ok: false, kind: 'session_lost' });
    expect(calls()).toHaveLength(4);
  });

  test('a program that is missing gives a failure, not a crash', async () => {
    const env = { PATH: root };
    const { adapter, turn } = setup([], { env });
    expect(await turn()).toMatchObject({ ok: false, kind: 'other', error: expect.stringContaining('was not found') });
    expect(await adapter.detect()).toBeNull();
    expect(await adapter.usage!()).toBeNull();
    const gone = setup([], { path: join(root, 'gone.exe') });
    expect(await gone.turn()).toMatchObject({ ok: false, error: expect.stringContaining('does not exist') });
    expect(await gone.adapter.detect()).toBeNull();
  });
});

describe.concurrent('outside turns', () => {
  test('detect finds the program and its version', async () => {
    const { adapter, calls, bin } = setup([{ lines: ['2.1.358 (Claude Code)'] }, { lines: ['no version here'] }]);
    const found = await adapter.detect();
    expect(found).toEqual({ path: expect.any(String), version: '2.1.358' });
    expect(found!.path.toLowerCase()).toBe(join(bin, 'claude.cmd').toLowerCase());
    expect(await adapter.detect()).toBeNull();
    expect(calls().map(({ args }) => args)).toEqual([['--version'], ['--version']]);
  });

  test('usage asks with the built-in command and reads the report', async () => {
    const { adapter, calls, dataDir } = setup([{ lines: recorded('usage-report') }, { lines: recorded('usage-command') }]);
    expect(await adapter.usage!()).toEqual({
      limits: [
        { label: '5 hours', usedPercent: 21, resetsAt: Date.UTC(2026, 11, 26) },
        { label: '7 days', usedPercent: 23, resetsAt: null },
        { label: '7 days, Opus', usedPercent: 4.5, resetsAt: Date.UTC(2026, 11, 27, 23) },
      ],
    });
    // Without a Claude subscription there is no report, which is not the same as nothing used.
    expect(await adapter.usage!()).toBeNull();
    expect(calls()[0]).toMatchObject({ stdin: '/usage', cwd: dataDir });
    expect(valueOf(calls()[0]!.args, '--tools')).toBe('');
  });

  test('release has nothing to stop', async () => {
    await expect(setup([]).adapter.release('a1')).resolves.toBeUndefined();
  });
});
