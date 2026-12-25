import { isAbsolute, relative } from 'node:path';
import { cleanEnv, findProgram, runProcess, type Env } from './process.ts';
import type { AgentAdapter, TurnEvent, TurnFailureKind, TurnInput, TurnResult, Usage } from './types.ts';

export type ClaudeOptions = {
  /** An existing folder outside every project. Checks that need no project run here. */
  dataDir: string;
  /** Overrides the search for `claude` on PATH. */
  path?: string;
  /** The hub's own environment. */
  env: Env;
  turnTimeoutMs: number;
  /** The hub tools an agent may call, without a prefix, such as `hub_get_room`. */
  hubTools: readonly string[];
};

/** The levels in the installed version's help. It ignores any other value and runs at its default. */
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const READ_TOOLS = ['Read', 'Glob', 'Grep'];
const WRITE_TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep'];
/** Claude Code adds this to some sessions whatever `--tools` says. It can only end the session. */
const UNREMOVABLE_TOOL = 'EndConversation';
/** Covers every tool that edits files, and starts at the project folder. The hub writes these files itself. */
const PROTECT_HUB_FOLDER = 'Edit(/.hub/**)';
const CHECK_TIMEOUT_MS = 30_000;
const MAX_EVENT_LINE = 200;
const MAX_ERROR = 2000;
const NOT_FOUND = 'Claude Code was not found. Install it, or check that "claude" is on PATH.';

export function createClaudeAdapter(options: ClaudeOptions): AgentAdapter {
  const { dataDir, env, turnTimeoutMs } = options;
  const badTool = options.hubTools.find((name) => !/^\w+$/.test(name));
  if (badTool !== undefined) throw new Error(`"${badTool}" is not a valid hub tool name.`);
  if (options.hubTools.length === 0) throw new Error('Claude needs at least one hub tool.');
  const hubTools = options.hubTools.map((name) => `mcp__hub__${name}`);

  const locate = () => options.path ?? findProgram('claude', env);

  async function runOnce(turn: TurnInput, sessionId: string | undefined): Promise<TurnResult> {
    const failed = (error: string, kind: TurnFailureKind = 'other'): TurnResult => {
      return { ok: false, sessionId: reader.sessionId ?? sessionId, error, kind };
    };
    const builtIn = turn.access === 'write' ? WRITE_TOOLS : READ_TOOLS;
    const stop = new AbortController();
    const reader = createReader(turn, [...builtIn, ...hubTools, UNREMOVABLE_TOOL], () => stop.abort());

    const file = locate();
    if (!file) return failed(NOT_FOUND);
    const args = [
      '-p', '--output-format', 'stream-json', '--verbose', '--restricted',
      '--tools', builtIn.join(','),
      '--permission-mode', 'acceptEdits', '--permission-prompts', 'none',
      '--mcp-config', hubConfig(turn.hubUrl), '--strict-mcp-config',
      '--allowedTools', ...hubTools,
    ];
    if (turn.access === 'write') args.push('--disallowedTools', PROTECT_HUB_FOLDER);
    if (turn.model !== undefined) args.push('--model', turn.model);
    if (turn.effort !== undefined) args.push('--effort', turn.effort);
    if (sessionId !== undefined) args.push('--resume', sessionId);

    let run;
    try {
      run = await runProcess({
        file,
        args,
        cwd: turn.cwd,
        env: cleanEnv(env, {
          HUB_TOKEN: turn.token,
          // The hub decides which model works, so an unavailable or refusing one fails instead of being replaced.
          CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: '1',
          CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: '1',
          // Otherwise a built-in server for publishing pages may load despite `--strict-mcp-config`.
          CLAUDE_CODE_DISABLE_ARTIFACT: '1',
        }),
        stdin: turn.prompt,
        timeoutMs: turnTimeoutMs,
        signal: AbortSignal.any([turn.signal, stop.signal]),
        onLine: reader.read,
        secrets: [turn.token],
      });
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error));
    }

    if (reader.problem) return failed(reader.problem);
    if (run.aborted) return failed('The turn was stopped.');
    if (run.timedOut) return failed(`Claude Code was stopped because the turn took over ${describeTime(turnTimeoutMs)}.`);
    const { result } = reader;
    if (result?.is_error === false && run.code === 0) {
      if (!reader.ready) return failed('Claude Code did not report which tools it had, so the turn does not count.');
      return { ok: true, sessionId: reader.sessionId };
    }
    const { error, kind } = explain(result, reader.errorCode, turn.model ?? reader.model);
    return failed(shorten(error || run.stderrTail.trim() || `Claude Code stopped with exit code ${run.code}.`, MAX_ERROR), kind);
  }

  return {
    async detect() {
      const path = locate();
      if (!path) return null;
      let version: string | undefined;
      try {
        const { code } = await runProcess({
          file: path,
          args: ['--version'],
          cwd: dataDir,
          env: cleanEnv(env),
          timeoutMs: CHECK_TIMEOUT_MS,
          onLine: (line) => void (version ??= line.match(/^\d+\.\d+\.\d+\S*/)?.[0]),
        });
        return code === 0 && version ? { path, version } : null;
      } catch {
        return null;
      }
    },

    async runTurn(turn) {
      const refused = checkInput(turn);
      if (refused) return { ok: false, sessionId: turn.sessionId, error: refused, kind: 'other' };
      const result = await runOnce(turn, turn.sessionId);
      if (result.ok || result.kind !== 'session_lost' || turn.sessionId === undefined) return result;
      turn.onEvent({ type: 'error', text: 'The earlier Claude session was not found. Starting a new one.' });
      return runOnce(turn, undefined);
    },

    // Every turn is its own process, so nothing keeps running in between.
    async release() {},

    /** Sends the built-in `/usage` command, which Claude Code answers itself without a model. */
    async usage() {
      const file = locate();
      if (!file) return null;
      let usage: Usage | null = null;
      try {
        await runProcess({
          file,
          args: [
            '-p', '--output-format', 'stream-json', '--verbose', '--restricted', '--tools', '',
            '--strict-mcp-config', '--no-session-persistence',
          ],
          cwd: dataDir,
          env: cleanEnv(env, { CLAUDE_CODE_DISABLE_ARTIFACT: '1' }),
          stdin: '/usage',
          timeoutMs: CHECK_TIMEOUT_MS,
          onLine(line) {
            const { usage_report } = parse(line);
            if (usage_report) usage = readUsageReport(object(usage_report));
          },
        });
      } catch {
        return null;
      }
      return usage;
    },
  };
}

/** Claude Code fills in the variable, so the token is in neither a file nor the command line. */
function hubConfig(hubUrl: string): string {
  const headers = { Authorization: 'Bearer ${HUB_TOKEN}' };
  return JSON.stringify({ mcpServers: { hub: { type: 'http', url: `${hubUrl}/mcp`, headers } } });
}

/** These values become arguments, so one starting with `-` would be read as an option. */
function checkInput({ model, effort, sessionId }: TurnInput): string | null {
  if (model !== undefined && !/^[a-z0-9][\w.:/@-]{0,199}(\[1m\])?$/i.test(model)) {
    return `The model name ${quote(model)} is not valid. Use an alias such as "sonnet" or a full name such as "claude-sonnet-5-6".`;
  }
  if (effort !== undefined && !EFFORTS.includes(effort)) {
    return `The effort ${quote(effort)} is not valid. Claude Code accepts ${EFFORTS.join(', ')}.`;
  }
  if (sessionId !== undefined && !/^[a-z0-9][a-z0-9-]{0,99}$/i.test(sessionId)) {
    return `The Claude session id ${quote(sessionId)} is not valid.`;
  }
  return null;
}

/** Follows one run's output. Fields and events it doesn't know are ignored. */
function createReader(turn: TurnInput, allowedTools: string[], stop: () => void) {
  const { cwd } = turn;
  const calls = new Map<string, string>();
  const emit = (type: 'text' | 'tool' | 'error', text: string) => turn.onEvent({ type, text });

  const reader = {
    sessionId: undefined as string | undefined,
    model: undefined as string | undefined,
    /** Claude Code's name for the error that ended the turn. */
    errorCode: '',
    result: undefined as Json | undefined,
    /** Set once the hub is connected and only allowed tools are present. */
    ready: false,
    /** Why the hub stopped the turn. */
    problem: '',

    read(line: string): void {
      if (reader.problem) return;
      const event = parse(line);
      if (typeof event.session_id === 'string') reader.sessionId = event.session_id;
      if (event.type === 'system') readSystem(event);
      else if (event.type === 'assistant') readAssistant(event);
      else if (event.type === 'user') readToolResults(event);
      else if (event.type === 'result') reader.result = event;
      else if (event.type === 'rate_limit_event') {
        const usage = readWindows(object(event.rate_limit_info));
        if (usage) turn.onEvent({ type: 'usage', usage });
      }
    },
  };

  function readSystem(event: Json): void {
    switch (event.subtype) {
      case 'init':
        return readInit(event);
      case 'permission_denied': {
        const id = string(event.tool_use_id);
        const reason = string(event.decision_reason) || string(event.message);
        emit('error', shorten(`${calls.get(id) ?? string(event.tool_name)} was blocked: ${reason}`));
        // The tool result repeats the refusal at length.
        calls.delete(id);
        return;
      }
      case 'model_fallback':
      case 'model_refusal_fallback':
        return emit('error', `Claude Code changed the model from ${string(event.original_model)} to ${string(event.fallback_model)}.`);
      case 'api_retry':
        return emit('error', `Request failed (${string(event.error) || 'unknown error'}). Claude Code is trying again.`);
    }
  }

  function readInit(event: Json): void {
    const status = string(objects(event.mcp_servers).find((server) => server.name === 'hub')?.status) || 'missing';
    const tools = Array.isArray(event.tools) ? event.tools.map(String) : null;
    const extra = tools?.filter((tool) => !allowedTools.includes(tool)) ?? [];
    if (status !== 'connected') reader.problem = `Claude Code could not connect to the hub (status: ${status}).`;
    else if (!tools) reader.problem = 'Claude Code did not list its tools.';
    else if (extra.length > 0) reader.problem = shorten(`Claude Code started with tools the hub did not allow: ${extra.join(', ')}.`);
    if (reader.problem) return stop();
    reader.ready = true;
    const model = string(event.model);
    if (model && model !== reader.model) emit('tool', `Model: ${model}`);
    reader.model = model || reader.model;
  }

  function readAssistant(event: Json): void {
    reader.errorCode = string(event.error);
    // An error message repeats what the result says.
    if (reader.errorCode) return;
    for (const item of objects(object(event.message).content)) {
      if (item.type === 'text' && string(item.text).trim()) emit('text', string(item.text));
      if (item.type === 'tool_use') {
        const call = describeCall(string(item.name), object(item.input), cwd);
        calls.set(string(item.id), call);
        emit('tool', call);
      }
    }
  }

  function readToolResults(event: Json): void {
    for (const item of objects(object(event.message).content)) {
      const call = calls.get(string(item.tool_use_id));
      if (item.type !== 'tool_result' || call === undefined) continue;
      calls.delete(string(item.tool_use_id));
      if (item.is_error !== true) continue;
      const text = string(item.content) || string(objects(item.content)[0]?.text);
      // Later lines can quote the file.
      const reason = text.replace(/<\/?tool_use_error>/g, '').trim().split('\n')[0];
      emit('error', shorten(`${call} failed: ${reason || 'no reason given'}`));
    }
  }

  return reader;
}

/** The inputs that say what a call is about. Message texts and file contents are left out. */
const TELLING_INPUTS = ['file_path', 'pattern', 'path', 'to', 'taskId', 'command', 'title', 'file', 'runId'];

function describeCall(name: string, input: Json, cwd: string): string {
  const tool = name.replace(/^mcp__hub__/, '');
  const parts = TELLING_INPUTS.map((key) => {
    const value = string(input[key]);
    return key === 'file_path' || key === 'path' ? shortPath(value, cwd) : value;
  }).filter(Boolean);
  return shorten([tool || 'Unknown tool', ...parts].join(' '));
}

function shortPath(path: string, cwd: string): string {
  if (!isAbsolute(path)) return path;
  const inside = relative(cwd, path);
  return inside.startsWith('..') || isAbsolute(inside) ? path : (inside || '.').replaceAll('\\', '/');
}

const SIGN_IN_CODES = ['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold'];

/** Prefers Claude Code's error names. Its wording decides only where they are missing or cover two cases. */
function explain(result: Json | undefined, code: string, model: string | undefined): { error: string; kind: TurnFailureKind } {
  const errors = Array.isArray(result?.errors) ? result.errors.map(String) : [];
  const error = result?.is_error === true ? string(result.result).trim() || errors.join('\n').trim() : '';
  const kind = (): TurnFailureKind => {
    if (result?.startup_failure_reason === 'resume_target_not_found') return 'session_lost';
    if (SIGN_IN_CODES.includes(code)) return 'signed_out';
    if (code === 'billing_error' || result?.api_error === 'usage_limit_reached') return 'quota';
    // The same name covers short throttling, which passes without waiting for a reset.
    if (code === 'rate_limit') return /^API Error: (Server is temporarily|Request rejected)/.test(error) ? 'other' : 'quota';
    if (code) return 'other';
    if (/^(Not logged in|Login expired|Failed to authenticate)/.test(error)) return 'signed_out';
    if (/^(You've hit your .*limit|Credit balance)/.test(error)) return 'quota';
    return 'other';
  };
  if (code === 'model_not_found') {
    return { error: `The model ${quote(model ?? 'default')} does not exist, or this Claude account can't use it.`, kind: 'other' };
  }
  return { error, kind: kind() };
}

/** Turn output and the `/usage` report name the same limits differently. */
const WINDOW_LABELS: Record<string, string> = {
  five_hour: '5 hours',
  seven_day: '7 days',
  session: '5 hours',
  weekly_all: '7 days',
  weekly_scoped: '7 days',
};
const windowLabel = (name: string) => WINDOW_LABELS[name] ?? name.replaceAll('_', ' ');

function readWindows(info: Json): Usage | null {
  const limits = Object.entries(object(info.unifiedWindows)).flatMap(([name, value]) => {
    const { utilization, resetsAt } = object(value);
    if (typeof utilization !== 'number') return [];
    return {
      label: windowLabel(name),
      // Fractions such as 0.07 don't multiply exactly.
      usedPercent: Math.round(utilization * 1000) / 10,
      resetsAt: typeof resetsAt === 'number' ? resetsAt * 1000 : null,
    };
  });
  return limits.length > 0 ? { limits } : null;
}

function readUsageReport(report: Json): Usage | null {
  const limits = objects(object(report.rate_limits).limits).flatMap(({ kind, percent, resets_at, scope }) => {
    if (typeof percent !== 'number') return [];
    const scoped = object(scope);
    const name = string(object(scoped.model).display_name) || string(object(scoped.surface).display_name);
    const resetsAt = Date.parse(string(resets_at));
    const label = windowLabel(string(kind));
    return {
      label: name ? `${label}, ${name}` : label,
      usedPercent: percent,
      resetsAt: Number.isNaN(resetsAt) ? null : resetsAt,
    };
  });
  return limits.length > 0 ? { limits } : null;
}

type Json = Record<string, unknown>;

function parse(line: string): Json {
  try {
    return object(JSON.parse(line));
  } catch {
    return {};
  }
}

const object = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
const objects = (value: unknown): Json[] => (Array.isArray(value) ? value.map(object) : []);
const string = (value: unknown): string => (typeof value === 'string' ? value : '');

const quote = (value: string) => JSON.stringify(shorten(value, 60));

/** On one line unless `max` allows a longer text. */
function shorten(value: string, max = MAX_EVENT_LINE): string {
  const text = max > MAX_EVENT_LINE ? value : value.replace(/\s+/g, ' ');
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function describeTime(ms: number): string {
  return ms < 120_000 ? `${Math.round(ms / 1000)} seconds` : `${Math.round(ms / 60_000)} minutes`;
}
