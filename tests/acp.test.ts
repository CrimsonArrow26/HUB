import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { ACP_IDLE_MS, createAcpAdapter, type AcpAdapter, type AcpOptions } from '../src/server/adapters/acp.ts';
import type { PermissionRequest, TurnEvent, TurnInput } from '../src/server/adapters/types.ts';
import type { AgentDefinition } from '../src/server/definitions.ts';

const fixture = join(import.meta.dirname, 'fixtures', 'fake-acp-agent.mjs');
// As long as a real one.
const token = `not-a-real-token_${['0123456789', 'qrstuvwxyz', 'ABCDEF'].join('')}`;
const hubUrl = 'http://127.0.0.1:4777';
// Real, because a short name such as "RUNNER~1" in the temp path would be refused like any other.
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'agent-hub-acp-')));
const adapters: AcpAdapter[] = [];
afterAll(async () => {
  await Promise.all(adapters.map((adapter) => adapter.close()));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

type Entry = Record<string, any>;

function setup(name: string, scenario: object = {}, options: Partial<AcpOptions> = {}, definition: Partial<AgentDefinition> = {}) {
  const folder = join(root, name);
  const project = join(folder, 'my project');
  mkdirSync(project, { recursive: true });
  const change = (next: object) => writeFileSync(join(folder, 'scenario.json'), JSON.stringify(next));
  change(scenario);
  const adapter = createAcpAdapter({
    definition: {
      id: 'fake', name: 'Fake', connect: 'acp', command: process.execPath, args: [fixture, folder], env: { FROM_DEFINITION: 'yes' }, models: [], ...definition,
    },
    env: { ...process.env, HUB_TOKEN: 'from the hub itself' },
    turnTimeoutMs: 20_000,
    ...options,
  });
  adapters.push(adapter);
  const events: TurnEvent[] = [];
  const turn = (steps: object[] = [{ say: 'done' }], input: Partial<TurnInput> = {}) =>
    // Copied as properties, so that `access` can change during a turn.
    adapter.runTurn(Object.defineProperties({
      agentId: 'a1',
      cwd: project,
      access: 'write',
      prompt: ['go', ...steps.map((step) => JSON.stringify(step))].join('\n'),
      hubUrl,
      token,
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
      onPermission: async () => 'reject',
    } as TurnInput, Object.getOwnPropertyDescriptors(input)));
  const log = (): Entry[] => {
    const file = join(folder, 'log.jsonl');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
  };
  return {
    adapter, folder, project, events, turn, change, log,
    calls: (method: string) => log().filter((entry) => entry.method === method).map(({ params }) => params),
    starts: () => log().filter((entry) => entry.start),
    texts: (type = 'text') => events.flatMap((event) => (event.type === type && 'text' in event ? [event.text] : [])),
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
const expectGone = (pid: number) => vi.waitFor(() => expect(isAlive(pid)).toBe(false), 5000);
const ask = (params: object, more: object = {}) => ({ ask: 'session/request_permission', params, ...more });
const allOptions = ['allow_always', 'reject_always', 'allow_once', 'reject_once'].map((kind) => ({ optionId: `id-${kind}`, name: kind, kind }));
const once = (toolCallId: string, more: object = {}) => ({ toolCall: { toolCallId, ...more }, options: allOptions });
const http = { mcpCapabilities: { http: true } };

describe.concurrent('sessions', () => {
  test('first turn passes the project folder and hub server, and returns the reply', async () => {
    const { turn, texts, calls, starts, project, events, adapter } = setup('first', { junk: 5 });
    const half = token.slice(0, 20);
    const result = await turn([
      { say: 'Hel' }, { say: `lo ${half}` }, { say: token.slice(20) },
      { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } } },
      { update: { sessionUpdate: 'tool_call', toolCallId: 't', title: `Edit ${token}` } },
      { update: { sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'failed' } },
      { say: 'one', id: '1' }, { say: 'two', id: '2' },
      { say: 'not for this session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'other' } }, session: 'other' },
    ]);
    expect(result).toEqual({ ok: true, sessionId: expect.stringMatching(/^s-/) });
    expect(texts()).toEqual(['Hello [redacted]', 'one', 'two', 'not for this session']);
    expect(texts('tool')).toEqual(['Edit [redacted]']);
    expect(texts('error')).toEqual(['Edit [redacted] failed.']);
    expect(calls('initialize')[0]).toMatchObject({ protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false } });
    expect(calls('session/new')).toEqual([
      { cwd: project, mcpServers: [{ type: 'http', name: 'hub', url: `${hubUrl}/mcp`, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] }] },
    ]);
    // Neither the arguments nor the environment hold a token, not even the hub's own.
    expect(starts()).toEqual([{ pid: expect.any(Number), start: [], env: { FROM_DEFINITION: 'yes' } }]);
    expect(JSON.stringify(events)).not.toContain(token);
    expect(await adapter.detect()).toEqual({ path: process.execPath, version: process.versions.node });
  });

  test('resume, then load, then new session with a summary, depending on what the agent offers', async () => {
    const cases = [
      { name: 'resume', scenario: { capabilities: { ...http, loadSession: true, sessionCapabilities: { resume: {} } } }, used: 'session/resume' },
      { name: 'load', scenario: { capabilities: { ...http, loadSession: true } }, used: 'session/load' },
      { name: 'neither', scenario: {}, used: 'session/new' },
      { name: 'forgets', scenario: { forgets: true, capabilities: { ...http, sessionCapabilities: { resume: {} } } }, used: 'session/new' },
    ];
    await Promise.all(cases.map(async ({ name, scenario, used }) => {
      const { turn, calls, texts, project } = setup(`session-${name}`, scenario, { summary: async (agentId) => `Summary for ${agentId}.` });
      const result = await turn(undefined, { sessionId: 'earlier' });
      const isNew = used === 'session/new';
      expect(result, name).toEqual({ ok: true, sessionId: isNew ? expect.stringMatching(/^s-/) : 'earlier' });
      expect(calls(used)[0], name).toMatchObject({ cwd: project, mcpServers: [{ name: 'hub' }] });
      expect(calls('session/new')).toHaveLength(isNew ? 1 : 0);
      expect(calls('session/prompt')[0].prompt[0].text.startsWith('Summary for a1.\n\ngo'), name).toBe(isNew);
      // Includes: replayed history is not shown as new messages.
      expect(texts(), name).toEqual(['done']);
      expect(texts('tool')).toEqual([]);
      expect(texts('error')).toEqual(name === 'forgets' ? ['Fake could not reopen its earlier session. Starting a new one.'] : []);
      // The session stays open, so the next turn only sends its prompt.
      const sessionId = result.sessionId!;
      await turn(undefined, { sessionId });
      expect(calls(used)).toHaveLength(1);
      expect(calls('session/prompt')).toHaveLength(2);
    }));
  });

  test('a session lost during a prompt is replaced once', async () => {
    const { turn, texts, calls } = setup('lost');
    const { sessionId } = await turn();
    const failing = [{ fail: { code: -32002, message: 'Resource not found', data: { sessionId } } }];
    expect(await turn(failing, { sessionId })).toMatchObject({ ok: false, kind: 'other' });
    expect(calls('session/new')).toHaveLength(2);
    expect(texts('error')).toEqual(['Fake no longer has its session. Starting a new one.']);
    // A missing file has the same code, and says nothing about the session.
    const missing = [{ fail: { code: -32002, message: 'Resource not found', data: { uri: 'file:///x' } } }];
    expect(await turn(missing)).toMatchObject({ ok: false, kind: 'other', error: expect.stringContaining('Resource not found') });
  });

  test('agent without HTTP support gets the local hub mcp program', async () => {
    const localMcp = { command: 'C:\\hub folder\\node.exe', args: ['main.ts', 'mcp'] };
    const { turn, calls } = setup('stdio', { capabilities: {} }, { localMcp });
    expect(await turn()).toMatchObject({ ok: true });
    const env = [{ name: 'HUB_URL', value: hubUrl }, { name: 'HUB_TOKEN', value: token }];
    expect(calls('session/new')[0].mcpServers).toEqual([{ name: 'hub', ...localMcp, env }]);
    expect(await setup('no-stdio', { capabilities: {} }).turn()).toMatchObject({ ok: false, kind: 'other', error: expect.stringContaining('local MCP program') });
  });

  test("model and thought level are set through the agent's own options, if it has them", async () => {
    const { turn, calls, texts, starts } = setup('options', { options: 'default' });
    const set = () => calls('session/set_config_option').map(({ configId, value }) => `${configId}=${value}`);
    const { sessionId } = await turn(undefined, { model: 'big', effort: 'high' });
    expect(set()).toEqual(['m=big', 't=high']);
    await turn(undefined, { sessionId, model: 'big', effort: 'high' });
    expect(set()).toHaveLength(2);
    // Without a choice, the agent gets back what it had.
    await turn(undefined, { sessionId });
    expect(set().slice(2)).toEqual(['m=small', 't=low']);
    const unknown = await turn(undefined, { sessionId, model: 'huge' });
    expect(unknown).toMatchObject({ ok: false, error: 'Fake does not offer the model "huge". It offers: small, big.' });
    expect(starts()).toHaveLength(1);
    expect(texts('error')).toEqual([]);

    const plain = setup('no-options');
    expect(await plain.turn(undefined, { model: 'big' })).toMatchObject({ ok: true });
    expect(plain.texts('error')).toEqual(['Fake has no model setting, so it uses its own model.']);
  });

  test('context size and cost are recorded when sent', async () => {
    const { turn, events } = setup('usage');
    const usage = (used: number, cost?: object) => ({ update: { sessionUpdate: 'usage_update', used, size: 200_000, cost } });
    await turn([usage(10), usage(5000, { amount: 0.045, currency: 'USD' }), { say: 'x' }, { stop: 'max_tokens' }]);
    expect(events.filter(({ type }) => type === 'usage')).toEqual([
      { type: 'usage', usage: { limits: [], contextUsed: 5000, contextSize: 200_000, cost: '0.045 USD' } },
    ]);
  });

  test('account limits are read from agents that report them, and never made up', async () => {
    const resetsAt = '2030-01-01T00:00:00Z';
    const at = Date.parse(resetsAt);
    const quota = { pools: [{ poolId: 'plan', meters: [
      { meterId: '5h', label: '5 hours, all', usedPercent: 40, resetsAt }, { meterId: 'week', used: 30, limit: 120 },
      { meterId: 'left', limit: 10, remaining: 1 }, { meterId: 'money', remaining: 5, unit: 'USD' }, { meterId: 'bad', usedPercent: 'x', status: 'ok' },
    ] }] };
    const capabilities = { mcpCapabilities: { http: true }, quota: {} };
    const { adapter, turn, events, calls } = setup('quota', { capabilities, quota });
    expect(await adapter.usage!()).toBeNull();
    await turn();
    const limits = [
      { label: '5 hours all', usedPercent: 40, resetsAt: at }, { label: 'week', usedPercent: 25, resetsAt: null }, { label: 'left', usedPercent: 90, resetsAt: null },
    ];
    expect(events.filter(({ type }) => type === 'usage')).toEqual([{ type: 'usage', usage: { limits } }]);
    expect(await adapter.usage!()).toEqual({ limits });
    expect(calls('quota/status')).toHaveLength(2);

    // Sent without being asked, by an agent with two pools of which one is used up.
    const pushed = setup('quota-pushed');
    await pushed.turn([{ quota: { pools: [{ poolId: 'a', label: 'Pro', state: 'exhausted', meters: [] }, { poolId: 'b', meters: [{ meterId: 'day', usedPercent: 5 }] }] } }, { say: 'x' }]);
    expect(pushed.events.filter(({ type }) => type === 'usage')).toEqual([{ type: 'usage', usage: { limits: [
      { label: 'Allowance, Pro', usedPercent: 100, resetsAt: null }, { label: 'day, b', usedPercent: 5, resetsAt: null },
    ] } }]);
    expect(pushed.calls('quota/status')).toEqual([]);

    // Neither nonsense nor silence harms the turn.
    expect(await setup('quota-odd', { capabilities, quota: { pools: 'x' } }).turn()).toMatchObject({ ok: true });
    expect(await setup('quota-silent', { capabilities, silent: 'quota/status' }).turn()).toMatchObject({ ok: true });
    expect(await setup('quota-over').turn([{ fail: { code: -32003, message: 'Weekly limit reached' } }])).toMatchObject({ ok: false, kind: 'quota', error: expect.stringContaining('Weekly limit reached') });
  });
});

describe.concurrent('requests from the agent', () => {
  test('permission request reaches approvals, and the answer is never allow_always', async () => {
    const seen: PermissionRequest[] = [];
    const later = [{ ask: 'session/request_permission', params: once('late') }, { ask: 'fs/write_text_file', params: { path: 'x', content: '' } }];
    const { turn, log, texts, adapter } = setup('permission', { askLater: later });
    onTestFinished(() => adapter.release('a1'));
    const onPermission = async (request: PermissionRequest) => {
      seen.push(request);
      if (request.title === 'broken') throw new Error('The approval screen failed.');
      return request.title === 'no' ? ('reject' as const) : ('allow_once' as const);
    };
    const onlyAlways = allOptions.filter(({ kind }) => kind.endsWith('always'));
    await turn([
      // The details came earlier; the request holds only the id.
      { update: { sessionUpdate: 'tool_call', toolCallId: '1', title: 'Run tests', kind: 'execute', rawInput: { command: 'npm', args: ['run', `my test ${token}`] }, locations: [{ path: 'C:\\p\\a.ts' }] } },
      ask(once('1')),
      ask(once('2', { title: 'no', rawInput: { command: 'git push' } })),
      ask(once('3', { title: 'broken' })),
      ask({ ...once('4', { title: 'always' }), options: onlyAlways }),
      ask({ ...once('5', { title: 'no' }), options: onlyAlways }),
      ask({ ...once('6'), sessionId: 'another' }),
    ], { onPermission });
    const selected = (kind: string) => ({ outcome: { outcome: 'selected', optionId: `id-${kind}` } });
    const cancelled = { outcome: { outcome: 'cancelled' } };
    const answers = () => log().filter((entry) => entry.answer).map(({ answer }) => answer);
    expect(answers()).toEqual([selected('allow_once'), selected('reject_once'), selected('reject_once'), cancelled, cancelled, cancelled]);
    expect(seen.slice(0, 2)).toEqual([
      { title: 'Run tests', kind: 'execute', command: 'npm run "my test [redacted]"', paths: ['C:\\p\\a.ts'] },
      { title: 'no', command: 'git push' },
    ]);
    expect(seen).toHaveLength(5);

    // After the turn, nothing is asked and nothing is allowed.
    await vi.waitFor(() => expect(log().filter((entry) => entry.late)).toHaveLength(2), 5000);
    expect(log().filter((entry) => entry.late).map(({ late }) => late)).toEqual([cancelled, { error: expect.objectContaining({ code: -32602 }) }]);
    expect(seen).toHaveLength(5);

    // Without the turn, changes are refused without asking.
    await turn([ask(once('7', { title: 'Edit', kind: 'edit' })), ask(once('8', { rawInput: { command: 'dir' } })), ask(once('9', { title: 'Look', kind: 'read' }))], { onPermission, access: 'read' });
    expect(answers().slice(6)).toEqual([selected('reject_once'), selected('reject_once'), selected('allow_once')]);
    expect(seen.slice(5).map(({ title }) => title)).toEqual(['Look']);
    expect(texts('error')).toContain('Edit was refused: this agent does not have the turn.');
  });

  test('cancelling a turn answers open permission requests as cancelled', async () => {
    const { turn, log, starts, calls } = setup('cancel');
    const stop = new AbortController();
    const running = turn([ask(once('1'), { background: true }), { untilCancelled: true }], {
      signal: stop.signal,
      onPermission: () => (stop.abort(), new Promise(() => {})),
    });
    expect(await running).toMatchObject({ ok: false, error: 'The turn was stopped.', kind: 'other' });
    expect(calls('session/cancel')).toHaveLength(1);
    await vi.waitFor(() => expect(log().find((entry) => entry.answer)?.answer).toEqual({ outcome: { outcome: 'cancelled' } }), 5000);
    // It stopped as asked, so it can go on with the next turn.
    expect(await turn()).toMatchObject({ ok: true });
    expect(await turn(undefined, { signal: AbortSignal.abort() })).toMatchObject({ ok: false, error: 'The turn was stopped.' });
    expect(starts()).toHaveLength(1);
    expect(calls('session/prompt')).toHaveLength(2);
  });

  test('file request outside the project folder is refused, and so is a write without the turn', async () => {
    const { turn, project, folder, log } = setup('files');
    const put = (path: string, content = 'private-data') => {
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, content);
    };
    put(join(project, 'a.txt'), 'one\r\ntwo\nthree');
    put(join(folder, 'outside', 'b.txt'));
    for (const name of ['.git\\config', '.hub\\turn.json', '.env', '.env.local', '.mcp.json', 'sub\\mcp.json']) put(join(project, name));
    symlinkSync(join(folder, 'outside'), join(project, 'way-out'), 'junction');
    symlinkSync(join(project, '.git'), join(project, 'way-git'), 'junction');
    const upper = project.toUpperCase();
    const refused = [
      join(folder, 'outside', 'b.txt'), `${project}\\..\\outside\\b.txt`, `${project} 2\\b.txt`, 'a.txt', project,
      `${project}\\way-out\\b.txt`, `${project}\\way-git\\config`,
      '\\\\127.0.0.1\\c$\\x', '//127.0.0.1/c$/x', `\\\\?\\${project}\\a.txt`,
      `${project}\\a.txt:hidden`, `${project}\\a.txt::$DATA`, `${project}\\.env::$DATA`, `${project}\\.env.`, `${project}\\.git \\config`, `${project}\\NUL`,
      `${project}\\.git\\config`, `${upper}\\.GIT\\CONFIG`, `${project}\\.hub\\turn.json`, `${project}\\.Env`, `${project}\\.env.local`, `${project}\\.mcp.json`, `${project}\\sub\\MCP.json`,
    ];
    // Windows makes these names only on some drives.
    if (existsSync(join(project, 'GIT~1'))) refused.push(`${project}\\GIT~1\\config`);
    const read = (path: string, more: object = {}) => ({ ask: 'fs/read_text_file', params: { path, ...more } });
    const write = (path: string, content = 'new', more: object = {}) => ({ ask: 'fs/write_text_file', params: { path, content }, ...more });
    const answersOf = async (steps: object[], input: Partial<TurnInput> = {}) => {
      const before = log().filter((entry) => entry.answer).length;
      expect(await turn(steps, input)).toMatchObject({ ok: true });
      return log().filter((entry) => entry.answer).slice(before).map(({ answer }) => answer);
    };

    const answers = await answersOf(refused.flatMap((path) => [read(path), write(path)]));
    for (const [index, answer] of answers.entries()) expect(answer, refused[index >> 1]).toEqual({ error: expect.objectContaining({ code: -32602 }) });
    expect(answers).toHaveLength(refused.length * 2);
    expect(JSON.stringify(answers)).not.toMatch(/private-data|outside\\\\/);
    expect(readFileSync(join(folder, 'outside', 'b.txt'), 'utf8')).toBe('private-data');
    expect(readFileSync(join(project, '.git', 'config'), 'utf8')).toBe('private-data');

    const file = join(project, 'a.txt');
    expect(await answersOf([
      read(file), read(`${upper}\\A.TXT`.replaceAll('\\', '/'), { line: 2, limit: 1 }), read(join(project, 'gone.txt')),
      write(join(project, 'new', 'deep', 'c.txt'), 'é'), write(file, 'short'),
    ])).toEqual([{ content: 'one\r\ntwo\nthree' }, { content: 'two\n' }, { error: expect.objectContaining({ code: -32002 }) }, {}, {}]);
    expect(readFileSync(join(project, 'new', 'deep', 'c.txt'), 'utf8')).toBe('é');
    expect(readFileSync(file, 'utf8')).toBe('short');

    const noTurn = { error: expect.objectContaining({ message: 'Only the agent that has the turn can change files.' }) };
    expect(await answersOf([write(file), read(file)], { access: 'read' })).toEqual([noTurn, { content: 'short' }]);
    // The turn can be taken away while the agent works.
    let access: 'read' | 'write' = 'write';
    const onPermission = async () => ((access = 'read'), 'reject' as const);
    const steps = [write(file, 'first'), ask(once('1', { title: 'x' })), write(file, 'second')];
    const [first, , second] = await answersOf(steps, { onPermission, get access() { return access; } });
    expect([first, second]).toEqual([{}, noTurn]);
    expect(readFileSync(file, 'utf8')).toBe('first');
  });
});

describe.concurrent('failures', () => {
  test('auth_required pauses the agent with sign-in steps', async () => {
    const authMethods = [{ id: 'web', name: 'Browser', description: 'Opens a page' }];
    const { turn, change, starts } = setup('signed-out', { signedOut: true, authMethods }, {}, { signIn: 'fake login' });
    const result = await turn();
    expect(result).toMatchObject({ ok: false, kind: 'signed_out' });
    expect(!result.ok && result.error).toBe(
      'Fake is not signed in. Run "fake login" in your own terminal, then start the agent again.\nIt offers these ways to sign in:\n- Browser: Opens a page',
    );
    // A new process reads the new login.
    change({});
    expect(await turn()).toMatchObject({ ok: true });
    expect(starts()).toHaveLength(2);
  });

  test('agent that writes junk, hangs or exits fails its turn and leaves the hub running', async () => {
    const cases: { name: string; scenario?: object; steps?: object[]; options?: Partial<AcpOptions>; error: RegExp; keeps?: boolean }[] = [
      { name: 'junk', scenario: { junk: 200 }, error: /does not answer in the Agent Client Protocol/ },
      { name: 'silent', scenario: { silent: 'initialize' }, options: { stepTimeoutMs: 1500 }, error: /did not answer within 1\.5 seconds while starting/ },
      { name: 'silent-session', scenario: { silent: 'session/new' }, options: { stepTimeoutMs: 1500 }, error: /while opening a session/ },
      { name: 'hangs', steps: [{ hang: true }], options: { turnTimeoutMs: 1500 }, error: /its turn took over 1\.5 seconds/ },
      { name: 'exits', steps: [{ exit: 3, stderr: `bad ${token}` }], error: /^Fake stopped unexpectedly with exit code 3\. bad \[redacted\]$/ },
      { name: 'version', scenario: { version: 2 }, error: /speaks version 2 .* needs version 1/ },
      { name: 'error', steps: [{ fail: { code: -32603, message: `Broke ${token} ${'x'.repeat(5000)}` } }], error: /^Fake reported an error: Broke \[redacted\] x+…$/, keeps: true },
      { name: 'refusal', steps: [{ stop: 'refusal' }], error: /refused to continue/, keeps: true },
      { name: 'own-cancel', steps: [{ stop: 'cancelled' }], error: /cancelled its own turn/, keeps: true },
      // Broken messages are skipped, and what a quota message says is no proof of its cause.
      { name: 'odd', steps: [{ raw: '[]' }, { raw: '{"id":99,"result":{}}' }, { raw: '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":1}}' }, { raw: 'null' }, { fail: { code: -32603, message: 'quota exceeded' } }], error: /quota exceeded/, keeps: true },
    ];
    const logged = vi.spyOn(console, 'error');
    onTestFinished(() => logged.mockRestore());
    await Promise.all(cases.map(async ({ name, scenario, steps, options, error, keeps = false }) => {
      const { turn, change, starts } = setup(`fail-${name}`, scenario, options);
      const result = await turn(steps);
      expect(result, name).toMatchObject({ ok: false, kind: 'other' });
      if (result.ok) return;
      expect(result.error, name).toMatch(error);
      expect(result.error.length).toBeLessThanOrEqual(2000);
      const { pid } = starts()[0]!;
      expect(isAlive(pid), name).toBe(keeps);
      change({});
      expect(await turn(), name).toMatchObject({ ok: true });
      expect(starts(), name).toHaveLength(keeps ? 1 : 2);
    }));
    expect(JSON.stringify(logged.mock.calls)).not.toContain(token);
    const missing = setup('fail-missing', {}, {}, { command: 'no-such-agent' });
    expect(await missing.turn()).toMatchObject({ ok: false, error: '"no-such-agent" was not found on PATH.' });
  });

  test('an agent that ignores being cancelled is ended', async () => {
    const { turn, starts } = setup('ignores', {}, { cancelGraceMs: 200 });
    const stop = new AbortController();
    const running = turn([{ say: 'x' }, { update: { sessionUpdate: 'tool_call', toolCallId: '1', title: 'busy' } }, { hang: true }], {
      signal: stop.signal,
      onEvent: () => stop.abort(),
    });
    expect(await running).toMatchObject({ ok: false, error: 'The turn was stopped.' });
    expect(isAlive(starts()[0]!.pid)).toBe(false);
  });
});

describe.concurrent('processes', () => {
  test('idle agent is stopped after 10 minutes and resumes on its next turn', async () => {
    expect(ACP_IDLE_MS).toBe(600_000);
    const scenario = { capabilities: { ...http, sessionCapabilities: { resume: {} } } };
    const { turn, starts, calls } = setup('idle', scenario, { idleMs: 300 });
    const { sessionId } = await turn();
    // A turn longer than the idle time is not idle.
    await turn([{ wait: 600 }, { say: 'still here' }], { sessionId });
    expect(starts()).toHaveLength(1);
    await expectGone(starts()[0]!.pid);
    expect(await turn(undefined, { sessionId })).toEqual({ ok: true, sessionId });
    expect(starts()).toHaveLength(2);
    expect(calls('session/resume')).toHaveLength(1);
  });

  test('turns of one agent wait for each other, and two agents stay separate', async () => {
    const { turn, log, events } = setup('two');
    const order: string[] = [];
    const run = (agentId: string, label: string, wait: number) =>
      turn([{ wait }, { say: label }], { agentId, token: `${token}-${agentId}`, onEvent: (event) => 'text' in event && order.push(event.text) });
    const results = await Promise.all([run('a', 'a1', 600), run('a', 'a2', 0), run('b', 'b1', 0)]);
    expect(results.every(({ ok }) => ok)).toBe(true);
    expect(order.indexOf('a1')).toBeLessThan(order.indexOf('a2'));
    expect(order.indexOf('b1')).toBeLessThan(order.indexOf('a1'));
    const perAgent = Object.groupBy(log().filter((entry) => entry.method === 'session/new'), ({ params }) => params.mcpServers[0].headers[0].value.slice(-1));
    expect(perAgent.a![0]!.pid).not.toBe(perAgent.b![0]!.pid);
    expect(new Set(log().map(({ pid }) => pid)).size).toBe(2);
    expect(events).toEqual([]);
  });

  test('a new token or project restarts the agent, and release and close end it with its children', async () => {
    const { turn, adapter, log, starts, folder, calls } = setup('ending', { child: true });
    const pids = () => log().flatMap(({ start, child, pid }) => (start ? [pid] : child ? [child] : []));
    const { sessionId } = await turn();
    await turn(undefined, { sessionId, token: 'another-token' });
    await turn(undefined, { sessionId, token: 'another-token', cwd: folder });
    expect(starts()).toHaveLength(3);
    expect(calls('session/new').map(({ cwd }) => cwd).at(-1)).toBe(folder);
    for (const pid of pids().slice(0, 4)) await expectGone(pid);

    await adapter.release('a1');
    await adapter.release('unknown');
    for (const pid of pids()) await expectGone(pid);

    // Closing stops a running turn, a waiting one, and one whose agent has only just been started.
    const running = turn([{ update: { sessionUpdate: 'tool_call', toolCallId: '1', title: 'busy' } }, { hang: true }]);
    const waiting = turn();
    await vi.waitFor(() => expect(calls('session/prompt')).toHaveLength(4), 5000);
    const starting = turn(undefined, { agentId: 'a2' });
    await sleep(5);
    await adapter.close();
    for (const result of await Promise.all([running, waiting, starting])) expect(result).toMatchObject({ ok: false, error: 'The turn was stopped.' });
    expect(calls('session/prompt')).toHaveLength(4);
    for (const pid of pids()) await expectGone(pid);
    expect(await turn()).toMatchObject({ ok: false, error: 'The hub is closing.' });
  });
});
