import { appendFileSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createCodexAdapter, type CodexOptions } from '../src/server/adapters/codex.ts';
import type { TurnEvent, TurnInput } from '../src/server/adapters/types.ts';

const fixtures = join(import.meta.dirname, 'fixtures', 'codex');
const token = `not-a-real-token-${'0123456789'.repeat(3)}`;
const threadId = '01a2af01-6194-7890-9c0f-f4bdeb604e9f';
/** When the recorded thread began, and just before its last recorded limits. */
const threadStartedAt = Date.parse('2026-12-25T21:00:33Z');
const beforeLastLimits = Date.parse('2026-12-25T21:01:12Z');
const nodeVersion = process.versions.node;

const root = mkdtempSync(join(tmpdir(), 'agent-hub-codex-'));
const fakeProgram = join(root, 'codex.exe');
beforeAll(() => {
  copyFileSync(process.execPath, fakeProgram);
  utimesSync(fakeProgram, 1000, 1000);
});
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

/** What one start of the fake program does. File names are fixtures. */
type Run = {
  stdout?: string;
  lines?: string[];
  stderr?: string;
  stderrText?: string;
  code?: number;
  hang?: boolean;
  answers?: string;
};
type Call = { args: string[]; token?: string; rustLog?: string; cwd: string; stdin: string };

let count = 0;

function setup(script: Run[] = [], options: Partial<CodexOptions> = {}) {
  const dir = join(root, String(++count));
  const [cwd, binDir, codexHome] = [join(dir, 'project'), join(dir, 'bin'), join(dir, 'home')];
  for (const folder of [cwd, binDir, codexHome]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(dir, 'script.json'), JSON.stringify(script));

  /** Adds a version folder, as an app update does. */
  function install(name: string, builtAt = 1000): string {
    mkdirSync(join(binDir, name), { recursive: true });
    const path = join(binDir, name, 'codex.exe');
    // Linked files share their time, so versions that must differ in age need a real copy.
    if (builtAt === 1000) linkSync(fakeProgram, path);
    else {
      copyFileSync(fakeProgram, path);
      utimesSync(path, builtAt, builtAt);
    }
    return path;
  }

  const events: TurnEvent[] = [];
  const stop = new AbortController();
  const env = {
    ...process.env,
    NODE_OPTIONS: `--import=${pathToFileURL(join(fixtures, 'fake-codex.mjs'))}`,
    FAKE_CODEX: dir,
    CODEX_HOME: codexHome,
    HUB_TOKEN: 'an-older-token',
    RUST_LOG: 'off',
  };
  const adapter = createCodexAdapter({ binDir, turnTimeoutMs: 20_000, hubTools: ['hub_get_room', 'hub_add_note'], env, ...options });
  const run = (turn: Partial<TurnInput> = {}) =>
    adapter.runTurn({
      agentId: 'a1',
      cwd,
      access: 'write',
      prompt: 'Build it: "é" 🚀',
      hubUrl: 'http://127.0.0.1:4777',
      token,
      signal: stop.signal,
      onEvent: (event) => events.push(event),
      onPermission: async () => 'reject',
      ...turn,
    });
  const calls = (): Call[] => {
    try {
      return readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  const texts = (type: string) => events.flatMap((event) => (event.type === type && 'text' in event ? [event.text] : []));
  return { dir, cwd, binDir, codexHome, install, adapter, events, texts, stop, run, calls };
}

/** One with a program installed. */
function ready(script: Run[] = [], options: Partial<CodexOptions> = {}) {
  const hub = setup(script, options);
  hub.install('v1');
  return hub;
}

const failed = (message: string): Run => ({ lines: [JSON.stringify({ type: 'turn.failed', error: { message } })], code: 1 });

describe('command', () => {
  const flags = (sandbox: string, setting: string[] = []) => [
    '--json', '--strict-config', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules',
    ...setting,
    '-c', 'approval_policy="never"',
    '-c', `sandbox_mode="${sandbox}"`,
    '-c', 'windows.sandbox="unelevated"',
    '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
    '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
    '-c', 'sandbox_workspace_write.network_access=false',
    '--disable', 'shell_tool', '--disable', 'apps', '--disable', 'plugins', '--disable', 'hooks',
    '--disable', 'memories', '--disable', 'goals', '--disable', 'image_generation',
    '--disable', 'computer_use', '--disable', 'browser_use', '--disable', 'in_app_browser',
    '-c', 'agents.enabled=false',
    '-c', 'skills.include_instructions=false',
    '-c', 'web_search="disabled"',
    '-c', 'mcp_servers.hub.url="http://127.0.0.1:4777/mcp"',
    '-c', 'mcp_servers.hub.bearer_token_env_var="HUB_TOKEN"',
    '-c', 'mcp_servers.hub.required=true',
    '-c', 'mcp_servers.hub.enabled_tools=["hub_get_room","hub_add_note"]',
    '-c', 'mcp_servers.hub.tools.hub_get_room.approval_mode="approve"',
    '-c', 'mcp_servers.hub.tools.hub_add_note.approval_mode="approve"',
  ];

  test('first turn and resume build the expected arguments', async () => {
    const { cwd, run, calls } = ready([{ stdout: 'first-turn.jsonl' }, { stdout: 'resumed-turn.jsonl' }]);
    await run();
    await run({ sessionId: threadId, prompt: 'Go on' });
    expect(calls()).toEqual([
      { args: ['exec', ...flags('workspace-write'), '-'], token, cwd, stdin: 'Build it: "é" 🚀' },
      { args: ['exec', 'resume', ...flags('workspace-write'), threadId, '-'], token, cwd, stdin: 'Go on' },
    ]);
  });

  test('read access starts the agent with no way to edit files', async () => {
    const { run, calls } = ready([{ stdout: 'first-turn.jsonl' }, { stdout: 'resumed-turn.jsonl' }]);
    await run({ access: 'read' });
    await run({ access: 'read', sessionId: threadId });
    expect(calls().map((call) => call.args)).toEqual([
      ['exec', ...flags('read-only'), '-'],
      ['exec', 'resume', ...flags('read-only'), threadId, '-'],
    ]);
  });

  test('model and effort are passed on first turn and resume', async () => {
    const { run, calls } = ready([{ stdout: 'first-turn.jsonl' }, { stdout: 'resumed-turn.jsonl' }]);
    await run({ model: 'gpt-6-luna', effort: 'low' });
    await run({ model: 'gpt-6.3-astra', effort: 'xhigh', sessionId: threadId });
    const setting = (model: string, effort: string) => ['-m', model, '-c', `model_reasoning_effort="${effort}"`];
    expect(calls().map((call) => call.args)).toEqual([
      ['exec', ...flags('workspace-write', setting('gpt-6-luna', 'low')), '-'],
      ['exec', 'resume', ...flags('workspace-write', setting('gpt-6.3-astra', 'xhigh')), threadId, '-'],
    ]);
  });

  test('a model or effort that could change the command is refused before anything starts', async () => {
    const { run, calls } = ready();
    for (const value of ['', '-m', '--json', 'a b', 'a"b', 'a\nb', 'a\\b', "a'b", 'a=b', '[a]', 'é', 'x'.repeat(101)]) {
      expect(await run({ model: value })).toMatchObject({ ok: false, kind: 'other', error: expect.stringMatching(/^The model ".*" is not valid\./) });
      expect(await run({ effort: value })).toMatchObject({ ok: false, kind: 'other', error: expect.stringMatching(/^The effort ".*" is not valid\./) });
    }
    expect(calls()).toEqual([]);
  });

  test('a hub tool name that could change the command is refused', () => {
    expect(() => setup([], { hubTools: ['hub_ok', 'a.b="x"'] })).toThrow('not a valid hub tool name');
  });
});

describe('events', () => {
  test('recorded stream gives session id, text and success', async () => {
    const { run, events } = ready([{ stdout: 'first-turn.jsonl', stderr: 'first-turn.stderr.txt' }]);
    expect(await run()).toEqual({ ok: true, sessionId: threadId });
    expect(events).toEqual([
      { type: 'text', text: 'I’ll carry out the requested steps in order.' },
      { type: 'tool', text: 'send_message to: alice, text: real turn one' },
      { type: 'tool', text: 'Added notes.txt' },
      { type: 'tool', text: 'Changed notes.txt' },
      { type: 'text', text: 'Sent “real turn one” to alice, created `notes.txt` with `alpha` and changed it to `beta`; the outside-folder patch was refused.' },
      { type: 'error', text: 'Edit refused: writing outside of the project' },
    ]);
  });

  test('rejected edit on stderr appears as an error event', async () => {
    const { run, texts } = ready([{ stdout: 'read-only-edits.jsonl', stderr: 'read-only-edits.stderr.txt' }]);
    expect(await run({ access: 'read' })).toMatchObject({ ok: true });
    expect(texts('error')).toEqual(Array(3).fill('Edit refused: writing is blocked by read-only sandbox'));
  });

  test('a refused hub call is an error event', async () => {
    const { run, texts } = ready([{ stdout: 'hub-call-refused.jsonl' }]);
    expect(await run()).toMatchObject({ ok: true });
    expect(texts('tool')).toEqual(['send_message to: bob, text: fake-n_auto']);
    expect(texts('error')).toEqual(['send_message failed: MCP tool call requires approval, but approval policy is never']);
  });

  test('missing fields, unknown events and lines that are not JSON are tolerated', async () => {
    const lines = [
      'not json', '', 'null', '7', '[]', '{}',
      '{"type":"thread.started"}', '{"type":"thread.started","thread_id":5}',
      '{"type":"item.completed"}', '{"type":"item.completed","item":null}', '{"type":"item.completed","item":{"type":"new_kind"}}',
      '{"type":"item.completed","item":{"type":"agent_message"}}',
      '{"type":"item.completed","item":{"type":"file_change","changes":[null,{"kind":"new"}]}}',
      '{"type":"item.completed","item":{"type":"mcp_tool_call","id":"1","status":"failed"}}',
      '{"type":"item.completed","item":{"type":"mcp_tool_call","id":"2","tool":"hub_x","status":"failed","result":{"content":[{"type":"text","text":"No such task."}]}}}',
      '{"type":"error"}', '{"type":"new.event"}', '{"type":"turn.completed"}',
    ];
    const { run, events } = ready([{ lines }]);
    expect(await run()).toEqual({ ok: true, sessionId: undefined });
    expect(events.map((event) => 'text' in event && event.text)).toEqual([
      'Changed a file', 'Changed a file', 'A tool', 'A tool failed: no reason given', 'hub_x', 'hub_x failed: No such task.',
    ]);
  });

  test('a command is shown, and long calls are cut to one line', async () => {
    const item = (value: object) => JSON.stringify({ type: 'item.completed', item: value });
    const lines = [
      item({ type: 'command_execution', command: 'npm test', status: 'completed' }),
      item({ type: 'mcp_tool_call', id: '1', tool: 'hub_add_note', arguments: { text: `a\nb ${'x'.repeat(500)}` }, status: 'completed' }),
    ];
    const { run, texts } = ready([{ lines }]);
    await run();
    const [command, call] = texts('tool');
    expect(command).toBe('Ran a command: npm test');
    expect(call).toMatch(/^hub_add_note text: a b x+…$/);
    expect(call).toHaveLength(200);
  });

  test('the token appears in no argument, event or error', async () => {
    const lines = [JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: `it is ${token}` } })];
    const { run, calls, events } = ready([{ lines, stderrText: `patch rejected: ${token}\nError: bad ${token}\n`, code: 1 }]);
    const result = await run();
    expect(result).toMatchObject({ ok: false, error: 'bad [redacted]' });
    expect(events).toEqual([
      { type: 'text', text: 'it is [redacted]' },
      { type: 'error', text: 'Edit refused: [redacted]' },
    ]);
    expect(calls()[0]!.token).toBe(token);
    expect(JSON.stringify(calls()[0]!.args)).not.toContain(token);
  });

  test('an error thrown by onEvent is not hidden', async () => {
    const { run } = ready([{ stdout: 'first-turn.jsonl' }]);
    const onEvent = () => {
      throw new Error('hub bug');
    };
    await expect(run({ onEvent })).rejects.toThrow('hub bug');
  });
});

describe('failures', () => {
  test('error stream gives ok: false with a readable reason', async () => {
    const { run, texts } = ready([{ stdout: 'api-error.jsonl', code: 1 }]);
    const error = 'unexpected status 404 Not Found: Unknown error, url: http://127.0.0.1:4813/x/y/responses';
    expect(await run()).toEqual({ ok: false, sessionId: '01a2af00-ca68-7563-99b6-0ad806bc5e35', kind: 'other', error });
    expect(texts('error')).toEqual([error]);
  });

  test('empty stdout with exit 1 reports the stderr reason', async () => {
    const { run } = ready([
      { stderrText: 'Reading prompt from stdin...\nError loading config.toml: unknown field `x`\n in -c flags\n', code: 1 },
      { stderrText: '2026-12-25T21:00:01.892784Z ERROR codex_core::session: no disk space\n', code: 1 },
      { stderr: 'hub-down.stderr.txt', code: 1 },
      { code: 3 },
    ]);
    const error = async () => {
      const result = await run();
      return result.ok ? 'ok' : `${result.kind}: ${result.error}`;
    };
    expect(await error()).toBe('other: Error loading config.toml: unknown field `x` in -c flags');
    expect(await error()).toBe('other: no disk space');
    expect(await error()).toBe('other: Codex could not connect to the hub.');
    expect(await error()).toBe('other: Codex ended without finishing its turn, with exit code 3.');
  });

  test('success needs both turn.completed and exit code 0', async () => {
    const { run } = ready([{ stdout: 'first-turn.jsonl', code: 1 }, { lines: ['{"type":"turn.started"}'], code: 0 }]);
    expect(await run()).toMatchObject({ ok: false, kind: 'other', sessionId: threadId });
    expect(await run()).toMatchObject({ ok: false, kind: 'other' });
  });

  test('sign-in and quota errors are recognised', async () => {
    const quota = [
      'You’ve hit your usage limit. Try again later.',
      'Your workspace is out of credits. Add credits to continue.',
      'You hit your spend cap set in your workspace. Increase your spend cap to continue.',
      'Quota exceeded. Check your plan and billing details.',
      'Your API key has reached its spend limit.',
      'To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.',
    ];
    const signedOut = [
      'Not logged in. Run `codex login` or set CODEX_API_KEY.',
      'unexpected status 401 Unauthorized: {"detail":"Unauthorized"}, url: https://chatgpt.com/backend-api/codex/responses',
      'exceeded retry limit, last status: 401 Unauthorized, request id: 1',
      'Your authentication session could not be refreshed automatically. Please log out and sign in again.',
    ];
    const other = ['exceeded retry limit, last status: 429 Too Many Requests', 'Selected model is at capacity. Please try a different model.'];
    const messages = [...quota, ...signedOut, ...other];
    const recorded = ['handwritten-usage-limit.jsonl', 'handwritten-signed-out.jsonl'].map((stdout) => ({ stdout, code: 1 }));
    const { run } = ready([...recorded, ...messages.map(failed)]);
    const kinds: string[] = [];
    for (let i = 0; i < messages.length + 2; i++) {
      const result = await run();
      kinds.push(result.ok ? 'ok' : result.kind);
    }
    expect(kinds).toEqual(['quota', 'signed_out', ...quota.map(() => 'quota'), ...signedOut.map(() => 'signed_out'), ...other.map(() => 'other')]);
  });

  test("an agent's own words about limits or sign-in do not change the kind", async () => {
    const lines = ['You’ve hit your usage limit.', 'Not logged in'].map((text) =>
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }),
    );
    const { run } = ready([{ lines, code: 1 }]);
    expect(await run()).toMatchObject({ ok: false, kind: 'other' });
  });

  test('a hub that refuses the token does not look like a signed-out account', async () => {
    const stderrText = 'Error: thread/start: required MCP servers failed to initialize: hub: unexpected status 401 Unauthorized\n';
    const { run } = ready([{ stderrText, code: 1 }]);
    expect(await run()).toMatchObject({ kind: 'other', error: 'Codex could not connect to the hub.' });
  });

  test('an unavailable model gives a readable reason', async () => {
    const { run } = ready([{ stdout: 'handwritten-unavailable-model.jsonl', code: 1 }]);
    expect(await run({ model: 'gpt-0-none' })).toMatchObject({
      ok: false,
      kind: 'other',
      error: "The 'gpt-0-none' model is not supported when using Codex with a ChatGPT account.",
    });
  });

  test('timeout and abort stop the turn', async () => {
    const late = ready([{ hang: true }], { turnTimeoutMs: 1500 });
    expect(await late.run()).toMatchObject({ ok: false, kind: 'other', error: expect.stringContaining('took longer than 2 seconds') });
    const stopped = ready([{ stdout: 'first-turn.jsonl', hang: true }]);
    const result = await stopped.run({ onEvent: () => stopped.stop.abort() });
    expect(result).toEqual({ ok: false, sessionId: threadId, kind: 'other', error: 'The turn was stopped.' });
  });
});

describe('sessions', () => {
  const lost: Run = { stderr: 'handwritten-session-lost.stderr.txt', code: 1 };

  test('unknown thread id starts a new session once', async () => {
    const { run, calls, texts } = ready([lost, { stdout: 'first-turn.jsonl' }]);
    expect(await run({ sessionId: threadId })).toEqual({ ok: true, sessionId: threadId });
    expect(calls().map((call) => call.args[1])).toEqual(['resume', '--json']);
    expect(calls().map((call) => call.stdin)).toEqual(Array(2).fill('Build it: "é" 🚀'));
    expect(texts('error')).toEqual(['Codex no longer has the earlier session, so a new one was started.']);

    const twice = ready([lost, lost, { stdout: 'first-turn.jsonl' }]);
    expect(await twice.run({ sessionId: threadId })).toMatchObject({ ok: false, kind: 'other' });
    expect(twice.calls()).toHaveLength(2);
  });

  test('other failures keep the session', async () => {
    const about = 'no rollout found for thread id';
    const { run, calls } = ready([
      { stderrText: `Error: thread/resume: ${about} 00000000-0000-7000-8000-000000000000\n`, code: 1 },
      { stderrText: `2026-12-25T21:00:01Z ERROR codex_core::tools::router: error=${about} ${threadId}\n`, code: 1 },
      { stdout: 'api-error.jsonl', stderr: lost.stderr, code: 1 },
    ]);
    for (let i = 1; i <= 3; i++) {
      expect(await run({ sessionId: threadId })).toMatchObject({ ok: false, kind: 'other' });
      expect(calls()).toHaveLength(i);
    }
  });

  test('a session id Codex could read as an option or a title is never passed on', async () => {
    const { run, calls, texts } = ready([{ stdout: 'first-turn.jsonl' }]);
    expect(await run({ sessionId: '--last' })).toEqual({ ok: true, sessionId: threadId });
    expect(calls()[0]!.args).not.toContain('--last');
    expect(calls()[0]!.args[1]).toBe('--json');
    expect(texts('error')).toHaveLength(1);
  });
});

describe('finding the program', () => {
  test('newest codex.exe is found again after its folder changes', async () => {
    const { binDir, install, adapter, run, calls } = setup([{ stdout: 'first-turn.jsonl' }, { stdout: 'first-turn.jsonl' }]);
    expect(await adapter.detect()).toBeNull();
    expect(await run()).toMatchObject({ ok: false, kind: 'other', error: expect.stringContaining('Codex was not found in') });

    mkdirSync(join(binDir, 'zz-other-program'));
    // The newest is neither the first nor the last by name.
    const newest = install('b', 3000);
    install('a');
    install('c', 2000);
    expect(await adapter.detect()).toEqual({ path: newest, version: nodeVersion });
    expect(await run()).toMatchObject({ ok: true });

    rmSync(join(binDir, 'b'), { recursive: true });
    expect(await adapter.detect()).toEqual({ path: join(binDir, 'c', 'codex.exe'), version: nodeVersion });
    expect(await run()).toMatchObject({ ok: true });
    expect(calls()).toHaveLength(2);
  });

  test('a folder that vanishes before the start is replaced by the new one', async () => {
    const hub = setup([{ stdout: 'first-turn.jsonl' }]);
    const old = hub.install('old', 3000);
    hub.install('new');
    const input: TurnInput = {
      agentId: 'a1', cwd: hub.cwd, prompt: 'go', hubUrl: 'http://127.0.0.1:4777', token, signal: hub.stop.signal,
      onEvent: () => {}, onPermission: async () => 'reject',
      // Read after the program is found and before it starts, so the update lands exactly in between.
      get access() {
        rmSync(join(old, '..'), { recursive: true, force: true });
        return 'write' as const;
      },
    };
    expect(await hub.adapter.runTurn(input)).toMatchObject({ ok: true });
    expect(hub.calls()).toHaveLength(1);
  });

  test('a configured path is used instead of searching', async () => {
    const other = setup();
    const path = other.install('mine');
    const { adapter } = ready([], { path });
    expect(await adapter.detect()).toEqual({ path, version: nodeVersion });
    const missing = ready([], { path: join(root, 'missing.exe') });
    expect(await missing.adapter.detect()).toBeNull();
    expect(await missing.run()).toMatchObject({ ok: false, error: expect.stringContaining('missing.exe" does not exist') });
  });

  test('a missing project folder is a readable failure', async () => {
    const { run, calls } = ready();
    expect(await run({ cwd: join(root, 'gone') })).toMatchObject({ ok: false, error: expect.stringContaining('does not exist') });
    expect(calls()).toEqual([]);
  });
});

describe('usage limits', () => {
  const usage = {
    limits: [
      { label: '5 hours', usedPercent: 0, resetsAt: 1798250439000 },
      { label: '7 days', usedPercent: 91, resetsAt: 1798347714000 },
    ],
  };

  function record(codexHome: string, content: string, name = `rollout-2026-12-26T02-30-33-${threadId}.jsonl`): string {
    const date = new Date(threadStartedAt);
    const parts = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0'));
    const folder = join(codexHome, 'sessions', ...parts);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, name), content);
    return join(folder, name);
  }
  const recorded = () => readFileSync(join(fixtures, 'session-record.jsonl'), 'utf8');
  const usageEvents = (events: TurnEvent[]) => events.filter((event) => event.type === 'usage');

  test('usage limits are read from recorded output', async () => {
    const { codexHome, run, events } = ready([{ stdout: 'resumed-turn.jsonl' }], { now: () => beforeLastLimits });
    record(codexHome, 'another thread', 'rollout-2026-12-26T02-30-33-01a2af01-61b1-7d60-8190-af164cf221aa.jsonl');
    // A huge line before the end, and an unfinished one after it.
    const path = record(codexHome, `{"text":"${'x'.repeat(1_000_000)}"}\n${recorded()}`);
    appendFileSync(path, '{"type":"event_msg","payload":{"type":"task_complete"}}\n{"type":"token_count"');
    expect(await run({ sessionId: threadId })).toMatchObject({ ok: true });
    expect(usageEvents(events)).toEqual([{ type: 'usage', usage }]);
  });

  test('a failed turn still reports its limits', async () => {
    const { codexHome, run, events } = ready([{ stdout: 'handwritten-usage-limit.jsonl', code: 1 }], { now: () => beforeLastLimits });
    record(codexHome, recorded());
    expect(await run()).toMatchObject({ ok: false, kind: 'quota' });
    expect(usageEvents(events)).toEqual([{ type: 'usage', usage }]);
  });

  test('limits from an earlier turn, for one model only, or unreadable are left out', async () => {
    const later = ready([{ stdout: 'resumed-turn.jsonl' }]);
    record(later.codexHome, recorded());
    await later.run({ sessionId: threadId });
    expect(usageEvents(later.events)).toEqual([]);

    const contents = [
      recorded().replaceAll('"limit_id":"codex"', '"limit_id":"codex_one_model"'),
      recorded().replaceAll('"rate_limits":{', '"rate_limits":null,"x":{'),
      recorded().replaceAll('"used_percent"', '"new_name"'),
      'not json "token_count"\n',
      '',
    ];
    for (const content of contents) {
      const hub = ready([{ stdout: 'resumed-turn.jsonl' }], { now: () => beforeLastLimits });
      record(hub.codexHome, content);
      expect(await hub.run()).toMatchObject({ ok: true });
      expect(usageEvents(hub.events)).toEqual([]);
    }
  });

  test('usage() asks the app server without a model turn', async () => {
    const { dir, adapter, calls } = ready([{ answers: 'rate-limits.jsonl' }]);
    const [hours, week] = usage.limits;
    // The app server gave the weekly reset one second later than the session record did.
    expect(await adapter.usage!()).toEqual({ limits: [hours, { ...week, resetsAt: 1798347715000 }] });
    expect(calls().map((call) => [call.args[0], call.token])).toEqual([['app-server', undefined]]);
    const asked: { method: string }[] = JSON.parse(readFileSync(join(dir, 'asked.json'), 'utf8'));
    expect(asked.map((request) => request.method)).toEqual(['initialize', 'initialized', 'account/rateLimits/read']);
  });

  test('usage() is null when Codex refuses, stops or is missing', async () => {
    expect(await ready([{}]).adapter.usage!()).toBeNull();
    expect(await setup().adapter.usage!()).toBeNull();
    // Without the preloaded file, the copy of Node looks for a script named app-server and exits.
    const stops = ready([], { env: { ...process.env, NODE_OPTIONS: '' } });
    expect(await stops.adapter.usage!()).toBeNull();
  });
});

test('release has nothing to stop', async () => {
  const { adapter, calls } = ready();
  await expect(adapter.release('a1')).resolves.toBeUndefined();
  expect(calls()).toEqual([]);
});
