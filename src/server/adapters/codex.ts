import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { holdInJob } from './job.ts';
import { cleanEnv, noteChild, runProcess, stopTree, type Env, type ProcessResult } from './process.ts';
import type { AgentAdapter, TurnFailureKind, TurnInput, TurnResult, Usage } from './types.ts';

export type CodexOptions = {
  /** The program to use instead of searching, from AGENT_HUB_CODEX. */
  path?: string;
  /** Where the desktop app keeps its `<version>\codex.exe` folders. By default, found through LOCALAPPDATA. */
  binDir?: string;
  turnTimeoutMs: number;
  /** The hub's MCP tools Codex may call. It can't see any others. */
  hubTools: string[];
  /** The hub's own environment. Hub tokens in it are removed. */
  env: Env;
  now?: () => number;
};

const VERSION_TIMEOUT_MS = 20_000;
const USAGE_TIMEOUT_MS = 30_000;
const EXIT_GRACE_MS = 2000;
/** An app update can remove the folder just found. More than a few times in a row is another problem. */
const FIND_ATTEMPTS = 3;
const MAX_REASON_LENGTH = 500;
const MAX_CALL_LENGTH = 200;
/** The last limits are a few lines from the end of the session record. The rest can be many megabytes. */
const RECORD_TAIL_BYTES = 256 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

const THREAD_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Can't be read as an option, and can't end the quoted text around it. */
const SETTING = /^[a-z0-9][a-z0-9._:/-]{0,99}$/i;

const DISABLED_FEATURES = [
  'shell_tool',
  'apps',
  'plugins',
  'hooks',
  'memories',
  'goals',
  'image_generation',
  'computer_use',
  'browser_use',
  'in_app_browser',
].flatMap((feature) => ['--disable', feature]);

/** Starts the `codex.exe` bundled with the Codex desktop app once per turn, without its shell. */
export function createCodexAdapter(options: CodexOptions): AgentAdapter {
  const { env, hubTools, turnTimeoutMs, now = Date.now } = options;
  const localAppData = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const binDir = options.binDir ?? join(localAppData, 'OpenAI', 'Codex', 'bin');
  const codexHome = env.CODEX_HOME || join(homedir(), '.codex');
  const badTool = hubTools.find((tool) => !/^\w+$/.test(tool));
  if (badTool !== undefined) throw new Error(`"${badTool}" is not a valid hub tool name.`);

  /** Runs `use` with the current program, and again if an update removed that program before it started. */
  async function withProgram<T>(use: (path: string) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const path = options.path ?? findNewest(binDir);
      if (!path) throw new Error(`Codex was not found in "${binDir}". Install the Codex app, or set AGENT_HUB_CODEX.`);
      try {
        return await use(path);
      } catch (error) {
        // Windows can't delete a running program, so a missing one never started.
        if (attempt === FIND_ATTEMPTS || existsSync(path)) throw error;
      }
    }
  }

  async function play(turn: TurnInput, sessionId: string | undefined): Promise<TurnResult> {
    const startedAt = now();
    const reader = createReader(turn);
    let run: ProcessResult;
    try {
      run = await withProgram((file) =>
        runProcess({
          file,
          args: turnArgs(turn, sessionId, hubTools),
          cwd: turn.cwd,
          // RUST_LOG could hide the refused edits, or fill stderr with other lines.
          env: cleanEnv(env, { HUB_TOKEN: turn.token, RUST_LOG: undefined }),
          stdin: turn.prompt,
          timeoutMs: turnTimeoutMs,
          signal: turn.signal,
          secrets: [turn.token],
          onLine: reader.read,
        }),
      );
    } catch (error) {
      // Once Codex is running, only an error thrown by the hub's own onEvent can end up here.
      if (reader.started) throw error;
      return { ok: false, sessionId, kind: 'other', error: error instanceof Error ? error.message : String(error) };
    }

    for (const [, reason] of run.stderrTail.matchAll(/patch rejected: (.+)/g)) {
      turn.onEvent({ type: 'error', text: `Edit refused: ${reason!.trim().replace(/; rejected by user approval settings$/, '')}` });
    }
    const threadId = reader.threadId ?? sessionId;
    if (reader.threadId) {
      const usage = await readRecordedUsage(codexHome, reader.threadId, startedAt);
      if (usage) turn.onEvent({ type: 'usage', usage });
    }

    const fail = (error: string, kind: TurnFailureKind = 'other'): TurnResult => ({ ok: false, sessionId: threadId, error, kind });
    if (run.aborted) return fail('The turn was stopped.');
    if (run.timedOut) return fail(`Codex was stopped because its turn took longer than ${Math.round(turnTimeoutMs / 1000)} seconds.`);
    if (reader.failure !== undefined) return fail(readableError(reader.failure), failureKind(reader.failure));
    if (run.code === 0 && reader.completed) return { ok: true, sessionId: threadId };
    if (sessionId && !reader.threadId && isUnknownThread(run.stderrTail, sessionId)) {
      return fail('Codex no longer has this session.', 'session_lost');
    }
    const reason = startupReason(run.stderrTail);
    if (/required MCP servers failed to initialize/.test(reason)) return fail('Codex could not connect to the hub.');
    return fail(reason || `Codex ended without finishing its turn, with exit code ${run.code}.`, failureKind(reason));
  }

  return {
    async detect() {
      try {
        return await withProgram(async (path) => {
          let output = '';
          const { code } = await runProcess({
            file: path,
            args: ['--version'],
            cwd: tmpdir(),
            env: cleanEnv(env),
            timeoutMs: VERSION_TIMEOUT_MS,
            onLine: (line) => (output += `${line}\n`),
          });
          const version = output.match(/\d+\.\d+\.\d+\S*/)?.[0];
          return code === 0 && version ? { path, version } : null;
        });
      } catch {
        return null;
      }
    },

    async runTurn(turn) {
      for (const [name, value] of [['model', turn.model], ['effort', turn.effort]] as const) {
        if (value === undefined || SETTING.test(value)) continue;
        const error = `The ${name} ${JSON.stringify(value.slice(0, 100))} is not valid. Use letters, digits and . _ : / - only, starting with a letter or digit.`;
        return { ok: false, sessionId: turn.sessionId, error, kind: 'other' };
      }
      // Codex would look up anything else as a session's title.
      const known = turn.sessionId !== undefined && THREAD_ID.test(turn.sessionId);
      if (known) {
        const result = await play(turn, turn.sessionId);
        if (result.ok || result.kind !== 'session_lost') return result;
      }
      if (turn.sessionId !== undefined) {
        turn.onEvent({ type: 'error', text: 'Codex no longer has the earlier session, so a new one was started.' });
      }
      return play(turn, undefined);
    },

    /** Nothing runs between turns. */
    async release() {},

    async usage() {
      try {
        return await withProgram((path) => askForUsage(path, cleanEnv(env)));
      } catch {
        return null;
      }
    },
  };
}

function findNewest(binDir: string): string | null {
  let newest: { path: string; builtAt: number } | null = null;
  let folders: string[] = [];
  try {
    folders = readdirSync(binDir);
  } catch {
    // Not installed.
  }
  for (const folder of folders) {
    const path = join(binDir, folder, 'codex.exe');
    try {
      const file = statSync(path);
      if (file.isFile() && (!newest || file.mtimeMs > newest.builtAt)) newest = { path, builtAt: file.mtimeMs };
    } catch {
      // The other folders hold other programs, and an update can remove one at any time.
    }
  }
  return newest?.path ?? null;
}

/** The command in docs/protocol.md. A resumed session forgets every one of these, so they are always all passed. */
function turnArgs(turn: TurnInput, sessionId: string | undefined, hubTools: string[]): string[] {
  const config = (key: string, value: string | boolean | string[]) => ['-c', `${key}=${JSON.stringify(value)}`];
  return [
    'exec',
    ...(sessionId ? ['resume'] : []),
    '--json',
    '--strict-config',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--ignore-rules',
    ...(turn.model === undefined ? [] : ['-m', turn.model]),
    ...(turn.effort === undefined ? [] : config('model_reasoning_effort', turn.effort)),
    ...config('approval_policy', 'never'),
    ...config('sandbox_mode', turn.access === 'write' ? 'workspace-write' : 'read-only'),
    ...config('windows.sandbox', 'unelevated'),
    ...config('sandbox_workspace_write.exclude_tmpdir_env_var', true),
    ...config('sandbox_workspace_write.exclude_slash_tmp', true),
    ...config('sandbox_workspace_write.network_access', false),
    ...DISABLED_FEATURES,
    ...config('agents.enabled', false),
    ...config('skills.include_instructions', false),
    ...config('web_search', 'disabled'),
    ...config('mcp_servers.hub.url', `${turn.hubUrl}/mcp`),
    ...config('mcp_servers.hub.bearer_token_env_var', 'HUB_TOKEN'),
    ...config('mcp_servers.hub.required', true),
    ...config('mcp_servers.hub.enabled_tools', hubTools),
    ...hubTools.flatMap((tool) => config(`mcp_servers.hub.tools.${tool}.approval_mode`, 'approve')),
    ...(sessionId ? [sessionId] : []),
    '-',
  ];
}

type Json = Record<string, unknown>;

/** Any missing or unexpected field reads as an empty object. */
const object = (value: unknown): Json => (typeof value === 'object' && value !== null ? (value as Json) : {});
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(object) : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

function parse(line: string): Json {
  try {
    return object(JSON.parse(line));
  } catch {
    return {};
  }
}

/** Turns the lines of `codex exec --json` into turn events, and keeps what decides the result. */
function createReader(turn: TurnInput) {
  const announced = new Set<unknown>();
  const emit = (type: 'text' | 'tool' | 'error', message: string) => {
    if (message) turn.onEvent({ type, text: message });
  };

  function readItem(item: Json, completed: boolean): void {
    const failed = item.status === 'failed';
    switch (item.type) {
      case 'agent_message':
        if (completed) emit('text', text(item.text));
        break;
      case 'mcp_tool_call': {
        const tool = text(item.tool) || 'A tool';
        // Shown when it starts, because a hub call can wait for up to 45 seconds.
        if (!announced.has(item.id)) emit('tool', describeCall(tool, object(item.arguments)));
        announced.add(item.id);
        if (completed && failed) {
          const reason = text(object(item.error).message) || text(list(object(item.result).content)[0]?.text);
          emit('error', `${tool} failed: ${shorten(reason || 'no reason given', MAX_REASON_LENGTH)}`);
        }
        break;
      }
      case 'file_change':
        if (!completed) break;
        for (const change of list(item.changes)) {
          const path = shortPath(turn.cwd, text(change.path));
          if (failed) emit('error', `Edit failed: ${path}`);
          else emit('tool', `${changeNames[text(change.kind)] ?? 'Changed'} ${path}`);
        }
        break;
      case 'command_execution':
        // The shell is removed, so this should never appear. If it does, it must be seen.
        if (completed) emit('tool', `Ran a command: ${shorten(text(item.command), MAX_CALL_LENGTH)}`);
        break;
      case 'error':
        if (completed) emit('error', readableError(text(item.message)));
        break;
    }
  }

  const reader = {
    started: false,
    completed: false,
    threadId: undefined as string | undefined,
    failure: undefined as string | undefined,
    read(line: string): void {
      reader.started = true;
      const event = parse(line);
      switch (event.type) {
        case 'thread.started':
          reader.threadId = text(event.thread_id) || undefined;
          break;
        case 'item.started':
        case 'item.completed':
          readItem(object(event.item), event.type === 'item.completed');
          break;
        case 'error':
          emit('error', readableError(text(event.message)));
          break;
        case 'turn.failed':
          reader.failure = text(object(event.error).message) || 'Codex gave no reason.';
          break;
        case 'turn.completed':
          reader.completed = true;
          break;
      }
    },
  };
  return reader;
}

const changeNames: Record<string, string> = { add: 'Added', delete: 'Deleted', update: 'Changed' };

function describeCall(tool: string, input: Json): string {
  const values = Object.entries(input).map(([name, value]) => `${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  return shorten([tool, values.join(', ')].filter(Boolean).join(' '), MAX_CALL_LENGTH);
}

/** On one line, cut to `length`. */
function shorten(value: string, length: number): string {
  const line = value.replace(/\s+/g, ' ').trim();
  return line.length > length ? `${line.slice(0, length - 1)}…` : line;
}

function shortPath(cwd: string, path: string): string {
  const inside = relative(cwd, path);
  return !path || inside.startsWith('..') || isAbsolute(inside) ? path || 'a file' : inside;
}

/** Some refusals from OpenAI's servers arrive as the raw JSON answer. */
function readableError(message: string): string {
  const body = parse(message.match(/\{.*\}/s)?.[0] ?? '');
  return shorten(text(object(body.error).message) || text(body.detail) || message, MAX_REASON_LENGTH);
}

/** What Codex printed when it stopped before its first event: from its last "Error" line on, without log details. */
function startupReason(stderr: string): string {
  const lines = stderr.split(/\r?\n/).filter((line) => line.trim());
  const from = lines.findLastIndex((line) => /^error\b/i.test(line));
  const reason = from === -1 ? (lines.at(-1) ?? '') : lines.slice(from).join(' ');
  return shorten(reason.replace(/^error: /i, '').replace(/^\S+Z +[A-Z]+ [\w:]+: /, ''), MAX_REASON_LENGTH);
}

function isUnknownThread(stderr: string, sessionId: string): boolean {
  return stderr
    .split(/\r?\n/)
    .some((line) => line.startsWith('Error: ') && line.includes(`no rollout found for thread id ${sessionId.toLowerCase()}`));
}

/** The messages are the ones in Codex's own source. Only the whole turn's failure is checked, never an agent's text. */
const failureKinds: [TurnFailureKind, RegExp][] = [
  [
    'quota',
    /^(You[’']ve hit your usage limit|Your workspace is out of credits|You hit your spend cap|Quota exceeded\.|Your API \w+ has reached its spend limit|To use Codex with your ChatGPT plan, upgrade)/,
  ],
  [
    'signed_out',
    /^Not logged in\b|^Your access token could not be refreshed|^Your authentication session could not be refreshed|^unexpected status 401 |^exceeded retry limit, last status: 401 /,
  ],
];

function failureKind(reason: string): TurnFailureKind {
  return failureKinds.find(([, pattern]) => pattern.test(reason))?.[0] ?? 'other';
}

/**
 * The limits Codex noted in this thread's session record since `since`. `codex exec --json` doesn't
 * print them. Reads nothing else from the record, and only its end.
 */
async function readRecordedUsage(codexHome: string, threadId: string, since: number): Promise<Usage | null> {
  try {
    const path = findRecord(codexHome, threadId);
    if (!path) return null;
    await using file = await open(path);
    const { size } = await file.stat();
    const length = Math.min(size, RECORD_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, size - length);
    for (const line of buffer.toString('utf8', 0, bytesRead).split('\n').reverse()) {
      if (!line.includes('"token_count"')) continue;
      const entry = parse(line);
      const payload = object(entry.payload);
      if (payload.type !== 'token_count') continue;
      // An older line would be shown as if it were current.
      if (!(Date.parse(text(entry.timestamp)) >= since)) return null;
      const usage = toUsage(payload.rate_limits);
      if (usage) return usage;
    }
  } catch {
    // The turn's result doesn't depend on its figures.
  }
  return null;
}

/** Records are filed under the local date the thread began, which its id (a UUID version 7) starts with. */
function findRecord(codexHome: string, threadId: string): string | null {
  if (!THREAD_ID.test(threadId)) return null;
  const startedAt = parseInt(threadId.replaceAll('-', '').slice(0, 12), 16);
  // The days around it, in case the time zone has changed since.
  for (const time of [startedAt, startedAt - DAY_MS, startedAt + DAY_MS]) {
    const date = new Date(time);
    const parts = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0'));
    const folder = join(codexHome, 'sessions', ...parts);
    if (!existsSync(folder)) continue;
    const name = readdirSync(folder).find((file) => file.startsWith('rollout-') && file.endsWith(`-${threadId}.jsonl`));
    if (name) return join(folder, name);
  }
  return null;
}

/** Session records and the app server spell the same fields differently. */
function toUsage(rateLimits: unknown): Usage | null {
  const snapshot = object(rateLimits);
  // Some models have a limit of their own, which isn't the account's.
  const limitId = snapshot.limit_id ?? snapshot.limitId ?? 'codex';
  if (limitId !== 'codex') return null;
  const limits: Usage['limits'] = [];
  for (const window of [object(snapshot.primary), object(snapshot.secondary)]) {
    const usedPercent = window.used_percent ?? window.usedPercent;
    const minutes = window.window_minutes ?? window.windowDurationMins;
    const resetsAt = window.resets_at ?? window.resetsAt;
    if (typeof usedPercent !== 'number') continue;
    limits.push({ label: windowLabel(minutes), usedPercent, resetsAt: typeof resetsAt === 'number' ? resetsAt * 1000 : null });
  }
  return limits.length ? { limits } : null;
}

function windowLabel(minutes: unknown): string {
  if (typeof minutes !== 'number' || minutes <= 0) return 'Limit';
  const [count, unit] = minutes % 1440 === 0 ? [minutes / 1440, 'day'] : minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

/**
 * Asks Codex's app server for the account limits, which needs no model turn. It isn't started with
 * `runProcess` because it stops answering once its input is closed.
 */
async function askForUsage(path: string, env: Record<string, string>): Promise<Usage | null> {
  const from = Date.now();
  const child = spawn(path, ['app-server', ...DISABLED_FEATURES], { cwd: tmpdir(), env, windowsHide: true });
  const job = child.pid === undefined ? null : holdInJob(child.pid);
  noteChild(child, from);
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()).once('error', () => resolve()));
  await new Promise((started, failed) => child.once('spawn', started).once('error', failed));
  for (const stream of child.stdio) stream?.on('error', () => {});
  child.stderr.resume();
  try {
    return await Promise.race([readLimits(child), exited.then(() => null), sleep(USAGE_TIMEOUT_MS, null, { ref: false })]);
  } finally {
    child.stdin.end();
    child.stdout.resume();
    await Promise.race([exited, sleep(EXIT_GRACE_MS)]);
    if (child.exitCode === null && child.signalCode === null) await stopTree(child.pid!);
    await job?.end(0);
  }
}

async function readLimits(child: ChildProcessWithoutNullStreams): Promise<Usage | null> {
  const send = (message: Json) => child.stdin.write(`${JSON.stringify(message)}\n`);
  send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'local_client', version: '1.0.0' } } });
  for await (const line of createInterface({ input: child.stdout })) {
    const answer = parse(line);
    if (answer.id === 1) {
      if (!answer.result) return null;
      send({ method: 'initialized' });
      send({ id: 2, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } });
    }
    if (answer.id === 2) return toUsage(object(answer.result).rateLimits);
  }
  return null;
}
