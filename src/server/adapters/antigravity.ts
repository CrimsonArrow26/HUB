import { existsSync } from 'node:fs';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { cleanEnv, findProgram, runProcess, type Env } from './process.ts';
import type { AgentAdapter, TurnEvent, TurnFailureKind, TurnInput, TurnResult, Usage } from './types.ts';

export type AntigravityOptions = {
  /** An existing folder outside every project and repository. Each agent's private folder is made here. */
  dataDir: string;
  /** Overrides the search for `agy` on PATH. */
  path?: string;
  /** The hub's own environment. */
  env: Env;
  turnTimeoutMs: number;
  /** The hub tools an agent may call, without a prefix, such as `hub_get_room`. */
  hubTools: readonly string[];
};

/** The values the installed version names in its own error. Each model accepts only some of them. */
const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
/**
 * Listed in every turn, because a conversation keeps the tools and the text it started with.
 * What a turn may write is up to its permission rules, which are read anew each time.
 */
const TOOLS = ['read_file', 'write_file', 'edit_file'];
/** The name of our agent definition. */
const AGENT = 'hubworker';
const PERMISSION_MODE = 'request-review';
const CHECK_TIMEOUT_MS = 30_000;
const MAX_EVENT_LINE = 200;
const MAX_ERROR = 2000;
const NOT_FOUND = 'Antigravity was not found. Install its command-line program, or check that "agy" is on PATH.';

/**
 * One agent's private folder. Antigravity gets it in place of the owner's `~/.gemini`, and starts inside it:
 * started in the project, it would load the project's own hooks, servers and agent definitions.
 */
type Home = ReturnType<typeof homeAt>;

function homeAt(dir: string) {
  return {
    dir,
    settings: join(dir, 'settings.json'),
    config: join(dir, 'config'),
    servers: join(dir, 'config', 'mcp_config.json'),
    /** Antigravity saves the hub's tools here once it has reached the hub. */
    hubSeen: join(dir, 'antigravity-cli', 'mcp', 'hub'),
    work: join(dir, 'work'),
    tmp: join(dir, 'tmp'),
  };
}

export function createAntigravityAdapter(options: AntigravityOptions): AgentAdapter {
  const { env, turnTimeoutMs, hubTools } = options;
  const badTool = hubTools.find((name) => !/^\w+$/.test(name));
  if (badTool !== undefined) throw new Error(`"${badTool}" is not a valid hub tool name.`);
  if (hubTools.length === 0) throw new Error('Antigravity needs at least one hub tool.');
  const dataDir = resolve(options.dataDir);
  const homes = join(dataDir, 'antigravity');
  /** For checks that belong to no agent. */
  const checkHome = homeAt(join(homes, 'check'));

  const locate = () => options.path ?? findProgram('agy', env);
  const privateEnv = ({ tmp }: Home) => cleanEnv(env, { AGY_CLI_DISABLE_AUTO_UPDATE: '1', TEMP: tmp, TMP: tmp });
  const privateArgs = ({ dir, settings }: Home) => ['--no-server', '--settings', settings, `--gemini_dir=${dir}`];

  async function prepareCheck(): Promise<void> {
    await mkdir(checkHome.work, { recursive: true });
    await mkdir(checkHome.tmp, { recursive: true });
    await writeJson(checkHome.settings, settingsWith([], ['command(*)', 'read_file(*)', 'write_file(*)']));
  }

  /** Writes everything anew, so nothing left in these folders can add tools, hooks or servers. */
  async function prepareTurn(home: Home, turn: TurnInput): Promise<void> {
    for (const folder of [home.config, home.work, home.tmp, home.hubSeen]) await remove(folder);
    for (const folder of [home.work, home.tmp, join(home.config, 'agents', AGENT)]) await mkdir(folder, { recursive: true });
    await writeJson(home.settings, turnSettings(home, turn, hubTools));
    await writeFile(join(home.config, 'agents', AGENT, 'agent.md'), agentDefinition(turn));
    await writeJson(home.servers, {
      mcpServers: {
        hub: {
          serverUrl: `${turn.hubUrl}/mcp`,
          headers: { Authorization: `Bearer ${turn.token}` },
          enabledTools: hubTools,
        },
      },
    });
  }

  async function runOnce(turn: TurnInput, sessionId: string | undefined): Promise<TurnResult> {
    const failed = (error: string, kind: TurnFailureKind = 'other'): TurnResult => {
      return { ok: false, sessionId: reader.sessionId ?? sessionId, error, kind };
    };
    const stop = new AbortController();
    const reader = createReader(turn, () => stop.abort());

    const file = locate();
    if (!file) return failed(NOT_FOUND);
    const home = homeAt(join(homes, 'agents', turn.agentId));
    const args = [
      ...privateArgs(home),
      '--agent', AGENT, '--disable-slash-commands',
      '--input-format', 'stream-json', '--output-format', 'stream-json',
    ];
    if (turn.model !== undefined) args.push('--model', turn.model);
    if (turn.effort !== undefined) args.push('--effort', turn.effort);
    if (sessionId !== undefined) args.push('--conversation', sessionId);

    let run;
    let hubSeen = false;
    try {
      await prepareTurn(home, turn);
      run = await runProcess({
        file,
        args,
        cwd: home.work,
        env: privateEnv(home),
        stdin: `${JSON.stringify({ event: 'user', message: { content: turn.prompt } })}\n`,
        timeoutMs: turnTimeoutMs,
        signal: AbortSignal.any([turn.signal, stop.signal]),
        onLine: reader.read,
        secrets: [turn.token],
      });
      hubSeen = existsSync(home.hubSeen) && (await readdir(home.hubSeen)).length > 0;
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error));
    } finally {
      // Antigravity can only read the token from a file. If this fails, the next turn replaces it.
      await remove(home.servers).catch(() => {});
    }

    if (reader.problem) return failed(reader.problem);
    if (run.aborted) return failed('The turn was stopped.');
    if (run.timedOut) return failed(`Antigravity was stopped because the turn took over ${describeTime(turnTimeoutMs)}.`);
    const { result } = reader;
    if (result?.status === 'SUCCESS' && run.code === 0) {
      const denied = objects(result.denied_actions).map((action) => string(action.display_name) || string(action.action) || 'unknown');
      if (denied.length > 0) {
        const names = [...new Set(denied)].join(', ');
        return failed(shorten(`Antigravity ended the turn early because it tried something the hub does not allow: ${names}.`));
      }
      if (!reader.ready) return failed('Antigravity did not report how it started, so the turn does not count.');
      // It says nothing when the hub can't be reached, and works on without the hub's tools.
      if (!hubSeen) return failed('Antigravity could not connect to the hub.');
      return { ok: true, sessionId: reader.sessionId };
    }
    const { error, kind } = explain(result, run.stderrTail);
    return failed(shorten(error || `Antigravity stopped with exit code ${run.code}.`, MAX_ERROR), kind);
  }

  return {
    async detect() {
      const path = locate();
      if (!path) return null;
      let version: string | undefined;
      try {
        await prepareCheck();
        const { code } = await runProcess({
          file: path,
          args: [`--gemini_dir=${checkHome.dir}`, '--version'],
          cwd: checkHome.work,
          env: privateEnv(checkHome),
          timeoutMs: CHECK_TIMEOUT_MS,
          onLine: (line) => void (version ??= line.match(/^\d+\.\d+\.\d+\S*/)?.[0]),
        });
        return code === 0 && version ? { path, version } : null;
      } catch {
        return null;
      }
    },

    async runTurn(turn) {
      const refused = checkInput(turn, dataDir);
      if (refused) return { ok: false, sessionId: turn.sessionId, error: refused, kind: 'other' };
      const result = await runOnce(turn, turn.sessionId);
      if (result.ok || result.kind !== 'session_lost' || turn.sessionId === undefined) return result;
      turn.onEvent({ type: 'error', text: 'The earlier Antigravity session was not found. Starting a new one.' });
      return runOnce(turn, undefined);
    },

    // Every turn is its own process, so nothing keeps running in between.
    async release() {},

    /** Antigravity answers this command itself, without a model. */
    async usage() {
      const file = locate();
      if (!file) return null;
      let usage: Usage | null = null;
      try {
        await prepareCheck();
        await runProcess({
          file,
          args: [...privateArgs(checkHome), 'usage', '--json'],
          cwd: checkHome.work,
          env: privateEnv(checkHome),
          timeoutMs: CHECK_TIMEOUT_MS,
          onLine: (line) => void (usage ??= readUsage(parse(line))),
        });
      } catch {
        return null;
      }
      return usage;
    },
  };
}

const remove = (path: string) => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
const writeJson = (path: string, value: unknown) => writeFile(path, JSON.stringify(value, null, 2));
const forwardSlashes = (path: string) => path.replaceAll('\\', '/');

/**
 * Whatever no rule covers would ask, and without a window that is a refusal.
 * A deny rule wins over an allow rule, also for other spellings of the same path.
 */
function turnSettings(home: Home, { cwd, access }: TurnInput, hubTools: readonly string[]) {
  const rule = (action: string, ...path: string[]) => `${action}(${forwardSlashes(resolve(...path))})`;
  const allow = [...hubTools.map((name) => `mcp(hub/${name})`), rule('read_file', cwd)];
  const deny = ['command(*)', 'execute_url(*)', 'read_url(*)', rule('read_file', home.config)];
  if (access === 'write') {
    allow.push(rule('write_file', cwd));
    deny.push(rule('write_file', cwd, '.hub'), rule('write_file', cwd, '.git'), rule('write_file', home.dir));
  } else {
    deny.push('write_file(*)');
  }
  return settingsWith(allow, deny);
}

function settingsWith(allow: string[], deny: string[]) {
  return {
    agentMode: '',
    toolPermission: PERMISSION_MODE,
    allowNonWorkspaceAccess: false,
    sharedServer: 'off',
    // Never spend the owner's paid credits once the included quota is used up.
    useG1Credits: false,
    trustedWorkspaces: [],
    permissions: { allow, ask: [], deny },
  };
}

function agentDefinition({ cwd }: TurnInput): string {
  const project = forwardSlashes(resolve(cwd));
  return `---
name: ${AGENT}
description: Works in an Agent Hub room.
tools:
${TOOLS.map((tool) => `  - ${tool}`).join('\n')}
excludeDefaultComponents: true
mainAgent: true
subagent: false
commandExecutionPolicy: off
---
You are one of several agents in an Agent Hub room, working on the project in ${project}.

- Your working directory is not the project. Always use full paths that start with ${project}/.
- Change files only in a turn in which the hub says you have the project folder, with write_file and edit_file. In other turns they are refused. Never change anything in its \`.hub\` or \`.git\` folder.
- Read the files with the project's rules that the hub names before other work, and follow them.
- You have no shell. To list or search files, use the tools of the "hub" MCP server.
- If a tool is missing or refused, say so. Never look for a way around it.
`;
}

/** Some of these values become arguments or paths, so one starting with `-` or holding `..` would change their meaning. */
function checkInput({ agentId, model, effort, sessionId, cwd }: TurnInput, dataDir: string): string | null {
  if (!/^[a-z0-9][a-z0-9_-]{0,99}$/i.test(agentId)) return `The agent id ${quote(agentId)} is not valid.`;
  if (model !== undefined && !/^[a-z0-9][\w.:/-]{0,199}$/i.test(model)) {
    return `The model name ${quote(model)} is not valid. Use a name from "agy models", such as "gemini-helium-low".`;
  }
  if (effort !== undefined && !EFFORTS.includes(effort)) {
    return `The effort ${quote(effort)} is not valid. Antigravity accepts ${EFFORTS.join(', ')}.`;
  }
  if (sessionId !== undefined && !/^[a-z0-9][a-z0-9-]{0,99}$/i.test(sessionId)) {
    return `The Antigravity session id ${quote(sessionId)} is not valid.`;
  }
  // The agent may read its whole project, and the other agents' tokens are in the data folder.
  if (isInside(cwd, dataDir) || isInside(dataDir, cwd)) {
    return "Antigravity cannot work in this project, because the hub's data folder and the project folder overlap.";
  }
  return null;
}

function isInside(folder: string, path: string): boolean {
  const inside = relative(folder, path);
  return !isAbsolute(inside) && !/^\.\.([\\/]|$)/.test(inside);
}

/** Follows one run's output. Fields and events it doesn't know are ignored. */
function createReader(turn: TurnInput, stop: () => void) {
  const { cwd } = turn;
  /** Text and calls arrive in several events with the same step number. */
  const texts = new Map<unknown, string>();
  const calls = new Set<unknown>();
  const emit = (type: 'text' | 'tool' | 'error', text: string) => turn.onEvent({ type, text });

  const reader = {
    sessionId: undefined as string | undefined,
    result: undefined as Json | undefined,
    /** Set once Antigravity has started with our settings and agent definition. */
    ready: false,
    /** Why the hub stopped the turn. */
    problem: '',

    read(line: string): void {
      if (reader.problem) return;
      const event = parse(line);
      const step = object(event.step_update);
      const result = object(event.result);
      const id = string(event.conversation_id) || string(step.conversation_id) || string(result.conversation_id);
      if (id) reader.sessionId = id;
      if (event.event === 'init') readInit(object(event.init));
      else if (event.event === 'step_update' && step.step_type === 'agent_response') readText(step);
      else if (event.event === 'step_update' && step.step_type === 'tool') readCall(step);
      else if (event.event === 'result') reader.result = result;
    },
  };

  /** The tool list in this event is the same for every agent, so it proves nothing. */
  function readInit(init: Json): void {
    const mode = string(init.permission_mode) || 'unknown';
    const agent = string(init.agent) || 'unknown';
    if (mode !== PERMISSION_MODE) reader.problem = `Antigravity did not use the hub's settings (permission mode: ${mode}).`;
    else if (agent !== AGENT) reader.problem = `Antigravity did not use the hub's agent definition (agent: ${agent}).`;
    if (reader.problem) {
      reader.problem = shorten(reader.problem);
      return stop();
    }
    reader.ready = true;
    if (string(init.model)) emit('tool', `Model: ${string(init.model)}`);
  }

  function readText(step: Json): void {
    const text = (texts.get(step.step_index) ?? '') + string(step.text_delta);
    texts.set(step.step_index, text);
    if (step.state !== 'DONE' && step.state !== 'ERROR') return;
    texts.delete(step.step_index);
    if (text.trim()) emit('text', text);
  }

  function readCall(step: Json): void {
    const info = object(step.tool_info);
    const call = describeCall(string(info.name) || string(step.tool_name), object(info.parameters), cwd);
    if (!calls.has(step.step_index)) emit('tool', call);
    calls.add(step.step_index);
    if (step.state !== 'ERROR') return;
    const message = string(object(info.error).message).trim();
    if (/Matches user-configured deny rule/.test(message)) return emit('error', shorten(`${call} was blocked: the hub does not allow it.`));
    // The agent sees these and goes on: a file it guessed at, or an input it then corrects. The owner has nothing to do.
    if (/^(file does not exist$|invalid: )/m.test(message)) return emit('tool', shorten(`${call}: ${message.split('\n')[0]}`));
    // Later lines can quote the file.
    emit('error', shorten(`${call} failed: ${message.split('\n')[0] || 'no reason given'}`));
  }

  return reader;
}

/** The inputs that say what a call is about. Message texts and file contents are left out. */
const TELLING_INPUTS = ['Path', 'pattern', 'path', 'to', 'taskId', 'command', 'title', 'file', 'runId'];

function describeCall(name: string, parameters: Json, cwd: string): string {
  const isMcp = name === 'call_mcp_tool';
  const server = string(parameters.ServerName);
  const tool = isMcp ? [server === 'hub' ? '' : server, string(parameters.ToolName)].filter(Boolean).join('/') : name;
  const input = isMcp ? object(parameters.Arguments) : parameters;
  const parts = TELLING_INPUTS.map((key) => {
    const value = string(input[key]);
    return key.toLowerCase() === 'path' ? shortPath(value, cwd) : value;
  }).filter(Boolean);
  return shorten([tool || 'Unknown tool', ...parts].join(' '));
}

function shortPath(path: string, cwd: string): string {
  if (!isAbsolute(path)) return path;
  return isInside(cwd, path) ? forwardSlashes(relative(cwd, path)) || '.' : path;
}

/** The lost session was seen in recorded output. The other two come from messages inside the program and its documentation. */
function explain(result: Json | undefined, stderr: string): { error: string; kind: TurnFailureKind } {
  const error = string(result?.error).trim() || readStderr(stderr);
  const kind = (): TurnFailureKind => {
    if (/^(error: )?conversation "[^"]*" not found/.test(error)) return 'session_lost';
    const all = `${error}\n${stderr}`;
    if (/authentication required|not logged into Antigravity|not signed in/i.test(all)) return 'signed_out';
    // RESOURCE_EXHAUSTED alone can be short throttling, which passes without waiting for a reset.
    if (/quota (reached|exhausted)|exhausted your quota|QUOTA_EXHAUSTED/i.test(all)) return 'quota';
    return 'other';
  };
  return { error, kind: kind() };
}

/** Prefers the plain message over the `AGY_ERROR` line, which repeats it as JSON. */
function readStderr(stderr: string): string {
  const lines = stderr.trim().split(/\r?\n/);
  const plain = lines.filter((line) => !line.startsWith('AGY_ERROR:')).join('\n').trim();
  const coded = lines.find((line) => line.startsWith('AGY_ERROR:'))?.slice('AGY_ERROR:'.length) ?? '';
  return plain || string(parse(coded).short_error);
}

const WINDOW_LABELS: Record<string, string> = { '5h': '5 hours', weekly: '7 days' };

function readUsage({ status, command }: Json): Usage | null {
  const { name, data } = object(command);
  if (status !== 'SUCCESS' || name !== 'usage') return null;
  const limits = objects(object(data).groups).flatMap((group) =>
    objects(group.buckets).flatMap(({ window, name: bucket, remaining_fraction: remaining, reset_time }) => {
      if (typeof remaining !== 'number' || remaining < 0 || remaining > 1) return [];
      const resetsAt = Date.parse(string(reset_time));
      const label = WINDOW_LABELS[string(window)] ?? (string(window) || string(bucket) || 'Limit');
      return {
        label: string(group.name) ? `${label}, ${string(group.name)}` : label,
        usedPercent: Math.round((1 - remaining) * 1000) / 10,
        resetsAt: Number.isNaN(resetsAt) ? null : resetsAt,
      };
    }),
  );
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
