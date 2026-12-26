import { lstat, mkdir, open, realpath, stat, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  client,
  methods,
  PROTOCOL_VERSION,
  RequestError,
  type AnyMessage,
  type ClientConnection,
  type InitializeResponse,
  type McpServer,
  type NewSessionRequest,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionUpdate,
  type ToolCallUpdate,
} from '@agentclientprotocol/sdk';
import { detect, type AgentDefinition } from '../definitions.ts';
import { cleanEnv, MAX_LINE_LENGTH, openProcess, redact, type Env, type OpenProcess } from './process.ts';
import type { AgentAdapter, PermissionRequest, TurnFailureKind, TurnInput, TurnResult, Usage } from './types.ts';

export type AcpOptions = {
  definition: AgentDefinition;
  /** The hub's own environment. */
  env: Env;
  turnTimeoutMs: number;
  /**
   * The hub's local MCP program, for agents that can't use MCP over HTTP. `command` is a full path. It
   * gets HUB_URL and HUB_TOKEN in its environment.
   */
  localMcp?: { command: string; args: string[] };
  /** What a new session should know when the agent's earlier one is lost. Goes before the turn's prompt. */
  summary?(agentId: string): string | Promise<string>;
  idleMs?: number;
  /** For each step before the prompt, such as starting or opening a session. */
  stepTimeoutMs?: number;
  /** How long a cancelled agent may take to finish its turn before it is ended. */
  cancelGraceMs?: number;
};

export type AcpAdapter = AgentAdapter & {
  /** Stops every running turn and process, and refuses new turns. */
  close(): Promise<void>;
};

export const ACP_IDLE_MS = 10 * 60_000;
const STEP_TIMEOUT_MS = 60_000;
const CANCEL_GRACE_MS = 5_000;
/** Account limits. Experimental in the protocol, so the package's stable part has no names for them. */
const QUOTA_STATUS = 'quota/status';
const QUOTA_UPDATE = 'quota/status_update';
const QUOTA_TIMEOUT_MS = 5_000;
const QUOTA_EXCEEDED = -32003;
/** Lines that aren't protocol messages, such as a stray log. More than this and the agent isn't speaking ACP. */
const MAX_JUNK_LINES = 100;
/** Messages received but not yet handled, in characters. */
const MAX_WAITING = 64 * 1024 * 1024;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOOL_CALLS = 1000;
const MAX_TEXT_EVENT = 32 * 1024;
const MAX_EVENT_LINE = 200;
const MAX_ERROR = 2000;
/** A longer command can't be read before approving it. */
const MAX_COMMAND = 20_000;
/** Kinds of tool call that need the turn. */
const CHANGING_KINDS = ['edit', 'delete', 'move', 'execute'];

const AUTH_REQUIRED = -32000;
const NOT_FOUND = -32002;
const INVALID_PARAMS = -32602;

/** Ends a turn with this result. */
class TurnError extends Error {
  readonly kind: TurnFailureKind;
  /** The process can't be trusted to take another turn. */
  readonly fatal: boolean;
  constructor(message: string, kind: TurnFailureKind = 'other', fatal = true) {
    super(message);
    this.kind = kind;
    this.fatal = fatal;
  }
}

/** The part of a turn in which the agent works, and may ask for things. */
type Work = {
  turn: TurnInput;
  sessionId: string;
  /** Aborted when the turn is stopped or over. */
  over: AbortController;
  text: string;
  messageId: string | null | undefined;
  calls: Map<string, Partial<ToolCallUpdate>>;
  /** File requests still running. The next turn must not start before they end. */
  files: Set<Promise<unknown>>;
};

type Connection = {
  key: string;
  secrets: string[];
  process: OpenProcess;
  rpc: ClientConnection;
  /** Rejects with a TurnError once the agent is unusable. */
  broken: Promise<never>;
  isBroken: boolean;
  info: InitializeResponse;
  sessionId?: string;
  options: SessionConfigOption[];
  usage?: { used: number; size: number; cost?: string };
  /** The account's limits as last reported. */
  limits?: Usage['limits'];
  work?: Work;
};

type AgentState = {
  /** Turns and stops for one agent, one after the other. */
  queue: Promise<unknown>;
  /** Aborted by `release` and `close`. */
  halt: AbortController;
  connection?: Connection;
  idle?: NodeJS.Timeout;
  /** What the agent used before the hub changed it, by option id. */
  defaults: Map<string, string>;
};

/** Runs any agent that speaks the Agent Client Protocol, version 1, as its definition describes. */
export function createAcpAdapter(options: AcpOptions): AcpAdapter {
  const { definition, env, turnTimeoutMs, localMcp } = options;
  const { name, command } = definition;
  const { idleMs = ACP_IDLE_MS, stepTimeoutMs = STEP_TIMEOUT_MS, cancelGraceMs = CANCEL_GRACE_MS } = options;
  if (definition.connect !== 'acp' || command === undefined) throw new Error(`${name} is not an agent the hub starts through ACP.`);
  if (localMcp && !isAbsolute(localMcp.command)) throw new Error('The local MCP program needs a full path.');

  const agents = new Map<string, AgentState>();
  let closed = false;

  function stateOf(agentId: string): AgentState {
    let state = agents.get(agentId);
    if (!state) agents.set(agentId, (state = { queue: Promise.resolve(), halt: new AbortController(), defaults: new Map() }));
    return state;
  }

  function enqueue<T>(state: AgentState, run: () => Promise<T>): Promise<T> {
    const result = state.queue.then(run);
    state.queue = result.catch(() => {});
    return result;
  }

  async function disconnect(state: AgentState): Promise<void> {
    const { connection } = state;
    if (!connection) return;
    await connection.process.stop();
    connection.rpc.close();
    if (state.connection === connection) state.connection = undefined;
  }

  function release(agentId: string): Promise<void> {
    const state = agents.get(agentId);
    if (!state) return Promise.resolve();
    clearTimeout(state.idle);
    state.halt.abort();
    state.halt = new AbortController();
    return enqueue(state, () => disconnect(state));
  }

  async function connect(turn: TurnInput, key: string, halt: AbortSignal): Promise<Connection> {
    const { promise: broken, reject } = Promise.withResolvers<never>();
    // Nobody may be waiting when an idle agent stops.
    broken.catch(() => {});
    const fail = (message: string) => {
      connection.isBroken = true;
      reject(new TurnError(message));
      void connection.process?.stop();
    };
    const secrets = [turn.token];
    const connection = { key, secrets, broken, isBroken: false, options: [] } as unknown as Connection;
    const stream = createStream({
      write: (text) => connection.process.write(text),
      onUpdate: (sessionId, update) => receiveUpdate(connection, sessionId, update),
      onQuota: (quota) => void (connection.limits = readQuota(quota, connection.secrets)),
      fail: (problem) => fail(`${name} ${problem}`),
    });

    connection.process = await openProcess({
      file: command!,
      args: definition.args,
      cwd: turn.cwd,
      env: cleanEnv(env, definition.env),
      onLine: stream.read,
      secrets,
    });
    void connection.process.exited.then(({ code, stderrTail, failure }) => {
      const reason = failure instanceof Error ? failure.message : stderrTail.trim();
      const ending = code === null ? 'stopped unexpectedly' : `stopped unexpectedly with exit code ${code}`;
      fail(shorten(`${name} ${ending}.${reason ? ` ${reason}` : ''}`, MAX_ERROR));
    });
    connection.rpc = client({ name: 'agent-hub' })
      .onRequest(methods.client.session.requestPermission, ({ params, signal }) => answerPermission(connection, params, signal))
      .onRequest(methods.client.fs.readTextFile, ({ params }) =>
        useFile(connection, params.sessionId, (work) => readProjectFile(work, params)),
      )
      .onRequest(methods.client.fs.writeTextFile, ({ params }) =>
        useFile(connection, params.sessionId, (work) => writeProjectFile(work, params)),
      )
      .connect(stream);

    try {
      connection.info = await step(connection, halt, 'starting', () =>
        connection.rpc.agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
          clientInfo: { name: 'agent-hub', title: 'Agent Hub', version: '1' },
        }),
      );
      const version = connection.info.protocolVersion;
      if (version !== PROTOCOL_VERSION) {
        throw new TurnError(`${name} speaks version ${version} of the Agent Client Protocol, and the hub needs version ${PROTOCOL_VERSION}.`);
      }
      return connection;
    } catch (error) {
      const failure = explain(connection, error);
      await connection.process.stop();
      connection.rpc.close();
      throw failure;
    }
  }

  /** Waits for one answer, but not if the agent breaks, the turn is stopped or time runs out. */
  async function step<T>(connection: Connection, signal: AbortSignal, doing: string, run: () => Promise<T>): Promise<T> {
    const { promise: stopped, reject } = Promise.withResolvers<never>();
    const onAbort = () => reject(new TurnError('The turn was stopped.'));
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(
      () => reject(new TurnError(`${name} did not answer within ${seconds(stepTimeoutMs)} while ${doing}.`)),
      stepTimeoutMs,
    );
    try {
      return await Promise.race([stopped, connection.broken, run()]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** Asks for the account's limits, if the agent can report them. A failure leaves what it reported before. */
  async function askQuota(connection: Connection): Promise<void> {
    const { quota } = record(connection.info.agentCapabilities);
    if (!quota || connection.isBroken) return;
    try {
      const signal = AbortSignal.timeout(QUOTA_TIMEOUT_MS);
      const answer = await step(connection, signal, 'reporting its limits', () => connection.rpc.agent.request(QUOTA_STATUS, {}));
      connection.limits = readQuota(answer, connection.secrets);
    } catch {
      // Limits are extra. The turn's own result says whether the agent works.
    }
  }

  function explain(connection: Connection, error: unknown): TurnError {
    if (error instanceof TurnError) return error;
    const clean = (text: string) => shorten(redact(text, connection.secrets), MAX_ERROR);
    if (error instanceof RequestError) {
      if (error.code === AUTH_REQUIRED) return new TurnError(clean(signInSteps(connection.info)), 'signed_out');
      if (error.code === QUOTA_EXCEEDED) return new TurnError(clean(`${name} has used up a limit of its account: ${error.message}`), 'quota', false);
      const details = string(record(error.data).details);
      return new TurnError(clean(`${name} reported an error: ${error.message}${details ? ` (${details})` : ''}`), 'other', false);
    }
    return new TurnError(clean(error instanceof Error ? error.message : String(error)));
  }

  function signInSteps(info: InitializeResponse | undefined): string {
    const ways = (info?.authMethods ?? [])
      .slice(0, 5)
      .map((method) => `- ${shorten(method.name)}${method.description ? `: ${shorten(method.description)}` : ''}`);
    const how = definition.signIn ? `Run "${definition.signIn}" in your own terminal` : `Open "${command}" in your own terminal and sign in there`;
    const steps = `${name} is not signed in. ${how}, then start the agent again.`;
    return ways.length > 0 ? `${steps}\nIt offers these ways to sign in:\n${ways.join('\n')}` : steps;
  }

  function hubServer(turn: TurnInput, info: InitializeResponse): McpServer {
    if (info.agentCapabilities?.mcpCapabilities?.http) {
      const headers = [{ name: 'Authorization', value: `Bearer ${turn.token}` }];
      return { type: 'http', name: 'hub', url: `${turn.hubUrl}/mcp`, headers };
    }
    if (!localMcp) throw new TurnError(`${name} can't use MCP over HTTP, and the hub's local MCP program is not available.`);
    const variables = [
      { name: 'HUB_URL', value: turn.hubUrl },
      { name: 'HUB_TOKEN', value: turn.token },
    ];
    return { name: 'hub', command: localMcp.command, args: localMcp.args, env: variables };
  }

  /** Continues the agent's session if it can, and returns the prompt to send. */
  async function openSession(connection: Connection, turn: TurnInput, signal: AbortSignal): Promise<string> {
    const { sessionId } = turn;
    if (sessionId !== undefined && connection.sessionId === sessionId) return turn.prompt;
    const { agent } = connection.rpc;
    const setup: NewSessionRequest = { cwd: turn.cwd, mcpServers: [hubServer(turn, connection.info)] };
    const { loadSession, sessionCapabilities } = connection.info.agentCapabilities ?? {};
    connection.sessionId = undefined;
    connection.usage = undefined;

    if (sessionId !== undefined && (sessionCapabilities?.resume || loadSession)) {
      const reopen = () =>
        sessionCapabilities?.resume
          ? agent.request(methods.agent.session.resume, { sessionId, ...setup })
          : agent.request(methods.agent.session.load, { sessionId, ...setup });
      // Options and context size can arrive before the answer.
      connection.sessionId = sessionId;
      try {
        const opened = await step(connection, signal, 'reopening its session', reopen);
        connection.options = opened.configOptions ?? [];
        return turn.prompt;
      } catch (error) {
        connection.sessionId = undefined;
        // Agents report a lost session in different ways, and an agent that can't reopen one can still work.
        if (!(error instanceof RequestError) || error.code === AUTH_REQUIRED) throw error;
        turn.onEvent({ type: 'error', text: `${name} could not reopen its earlier session. Starting a new one.` });
      }
    }

    const opened = await step(connection, signal, 'opening a session', () => agent.request(methods.agent.session.new, setup));
    connection.sessionId = opened.sessionId;
    connection.options = opened.configOptions ?? [];
    if (sessionId === undefined) return turn.prompt;
    const summary = (await options.summary?.(turn.agentId))?.trim();
    return summary ? `${summary}\n\n${turn.prompt}` : turn.prompt;
  }

  /** Uses the agent's own option. Without a wanted value, puts back what the agent had before the hub changed it. */
  async function setOption(
    state: AgentState, connection: Connection, category: 'model' | 'thought_level', wanted: string | undefined, turn: TurnInput, signal: AbortSignal,
  ): Promise<void> {
    const label = category === 'model' ? 'model' : 'effort';
    const option = connection.options.find((item) => item.type === 'select' && item.category === category);
    if (option?.type !== 'select') {
      if (wanted !== undefined) turn.onEvent({ type: 'error', text: `${name} has no ${label} setting, so it uses its own ${label}.` });
      return;
    }
    const values = option.options.flatMap((item) => ('group' in item ? item.options.map(({ value }) => value) : [item.value]));
    const value = wanted ?? state.defaults.get(option.id);
    if (value === undefined || value === option.currentValue) return;
    if (!values.includes(value)) {
      // The default may not exist for another model. Then the agent's choice is as good.
      if (wanted === undefined) return;
      const offered = values.slice(0, 20).join(', ');
      throw new TurnError(shorten(`${name} does not offer the ${label} "${wanted}". It offers: ${offered}.`, MAX_ERROR), 'other', false);
    }
    if (!state.defaults.has(option.id)) state.defaults.set(option.id, option.currentValue);
    const { configOptions } = await step(connection, signal, `changing its ${label}`, () =>
      connection.rpc.agent.request(methods.agent.session.setConfigOption, {
        sessionId: connection.sessionId!,
        configId: option.id,
        value,
      }),
    );
    connection.options = configOptions;
    const now = configOptions.find((item) => item.id === option.id);
    if (now?.type === 'select' && now.currentValue !== value) {
      throw new TurnError(shorten(`${name} kept the ${label} "${now.currentValue}" instead of "${value}".`), 'other', false);
    }
  }

  async function work(connection: Connection, turn: TurnInput, prompt: string, signal: AbortSignal, halt: AbortSignal): Promise<void> {
    const sessionId = connection.sessionId!;
    const over = new AbortController();
    const current: Work = { turn, sessionId, over, text: '', messageId: undefined, calls: new Map(), files: new Set() };
    const { promise: stopped, reject } = Promise.withResolvers<never>();
    let timer = setTimeout(
      () => reject(new TurnError(`${name} was stopped because its turn took over ${seconds(turnTimeoutMs)}.`)),
      turnTimeoutMs,
    );
    const onAbort = () => {
      // Answers open permission requests, and refuses file changes from here on.
      over.abort();
      if (halt.aborted) return reject(new TurnError('The turn was stopped.'));
      clearTimeout(timer);
      timer = setTimeout(() => reject(new TurnError('The turn was stopped.')), cancelGraceMs);
      connection.rpc.agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => {});
    };
    connection.work = current;
    try {
      const answer = connection.rpc.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: prompt }] });
      signal.addEventListener('abort', onAbort);
      if (signal.aborted) onAbort();
      const { stopReason } = await Promise.race([stopped, connection.broken, answer]);
      if (signal.aborted) throw new TurnError('The turn was stopped.', 'other', false);
      if (stopReason !== 'end_turn') throw new TurnError(stopReasons[stopReason] ?? `${name} ended its turn early (${shorten(String(stopReason))}).`, 'other', false);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      over.abort();
      connection.work = undefined;
      await Promise.allSettled(current.files);
      flushText(connection, current, true);
      await askQuota(connection);
      const { usage, limits = [] } = connection;
      if (usage || limits.length > 0) {
        turn.onEvent({ type: 'usage', usage: { limits, ...(usage && { contextUsed: usage.used, contextSize: usage.size, ...(usage.cost && { cost: usage.cost }) }) } });
      }
    }
  }

  const stopReasons: Record<string, string> = {
    cancelled: `${name} cancelled its own turn.`,
    max_tokens: `${name} stopped because it reached its limit for one answer.`,
    max_turn_requests: `${name} stopped because it reached its limit of model requests for one turn.`,
    refusal: `${name} refused to continue.`,
  };

  async function runTurn(state: AgentState, turn: TurnInput, halt: AbortSignal): Promise<TurnResult> {
    const signal = AbortSignal.any([turn.signal, halt]);
    const stopped: TurnResult = { ok: false, sessionId: turn.sessionId, error: 'The turn was stopped.', kind: 'other' };
    if (signal.aborted) return stopped;
    let sessionId = turn.sessionId;
    try {
      // The project and the token are fixed when the agent starts.
      const key = JSON.stringify([turn.cwd, turn.hubUrl, turn.token]);
      if (state.connection && (state.connection.isBroken || state.connection.key !== key)) await disconnect(state);
      const connection = (state.connection ??= await connect(turn, key, signal));

      for (let input = turn; ; input = { ...turn, sessionId }) {
        const prompt = await openSession(connection, input, signal);
        const lost = connection.sessionId!;
        sessionId = lost;
        // The model first: the levels of effort can depend on it.
        await setOption(state, connection, 'model', turn.model, turn, signal);
        await setOption(state, connection, 'thought_level', turn.effort, turn, signal);
        try {
          await work(connection, turn, prompt, signal, halt);
          return { ok: true, sessionId };
        } catch (error) {
          // The code also covers missing files, so it must name this session.
          if (!(error instanceof RequestError && error.code === NOT_FOUND && record(error.data).sessionId === lost)) throw error;
          connection.sessionId = undefined;
          const text = `${name} no longer has its session.`;
          if (input !== turn) throw new TurnError(text, 'session_lost');
          turn.onEvent({ type: 'error', text: `${text} Starting a new one.` });
        }
      }
    } catch (error) {
      const failure = state.connection ? explain(state.connection, error) : error;
      if (!(failure instanceof TurnError) || failure.fatal) await disconnect(state);
      const kind = failure instanceof TurnError ? failure.kind : 'other';
      const text = failure instanceof Error ? failure.message : String(failure);
      return { ok: false, sessionId, error: shorten(redact(text, [turn.token]), MAX_ERROR), kind };
    }
  }

  return {
    detect: () => detect(definition, env),

    /** Only from an agent that is running now, because starting one for this would take a while. */
    async usage() {
      for (const { connection } of agents.values()) {
        if (!connection?.info || connection.work) continue;
        await askQuota(connection);
        if (connection.limits?.length) return { limits: connection.limits };
      }
      return null;
    },

    async runTurn(turn) {
      if (closed) return { ok: false, sessionId: turn.sessionId, error: 'The hub is closing.', kind: 'other' };
      const state = stateOf(turn.agentId);
      clearTimeout(state.idle);
      const halt = state.halt.signal;
      return enqueue(state, async () => {
        const result = await runTurn(state, turn, halt);
        clearTimeout(state.idle);
        if (state.connection && !halt.aborted) {
          state.idle = setTimeout(() => void enqueue(state, () => disconnect(state)), idleMs);
          state.idle.unref();
        }
        return result;
      });
    },

    release,

    async close() {
      closed = true;
      await Promise.all([...agents.keys()].map(release));
    },
  };

  function receiveUpdate(connection: Connection, sessionId: string, update: SessionUpdate): void {
    if (sessionId !== connection.sessionId) return;
    if (update.sessionUpdate === 'usage_update') {
      const { used, size, cost } = update;
      if (!isCount(used) || !isCount(size)) return;
      const spent = cost && isCount(cost.amount) ? shorten(redact(`${cost.amount} ${cost.currency}`, connection.secrets), 40) : undefined;
      connection.usage = { used, size, cost: spent };
      return;
    }
    if (update.sessionUpdate === 'config_option_update') {
      if (Array.isArray(update.configOptions)) connection.options = update.configOptions;
      return;
    }
    // Between turns this is replayed history.
    const { work } = connection;
    if (!work) return;
    if (update.sessionUpdate === 'agent_message_chunk') {
      if (update.content?.type !== 'text' || typeof update.content.text !== 'string') return;
      if (work.messageId !== update.messageId) flushText(connection, work, true);
      work.messageId = update.messageId;
      work.text += update.content.text;
      if (work.text.length > MAX_TEXT_EVENT) flushText(connection, work, false);
      return;
    }
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return;
    flushText(connection, work, true);
    const id = string(update.toolCallId);
    const earlier = work.calls.get(id);
    const call = merge(earlier, update);
    if (earlier || work.calls.size < MAX_TOOL_CALLS) work.calls.set(id, call);
    const title = shorten(redact(string(call.title) || 'Used a tool', connection.secrets));
    if (update.sessionUpdate === 'tool_call') work.turn.onEvent({ type: 'tool', text: title });
    if (update.status === 'failed') work.turn.onEvent({ type: 'error', text: shorten(`${title} failed.`) });
  }

  async function answerPermission(connection: Connection, params: RequestPermissionRequest, cancelled: AbortSignal): Promise<RequestPermissionResponse> {
    const refused: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } };
    const { work } = connection;
    if (!work || params.sessionId !== work.sessionId || work.over.signal.aborted) return refused;
    // Never an option that the agent would remember.
    const answer = (kind: 'allow_once' | 'reject_once'): RequestPermissionResponse => {
      const option = params.options.find((item) => item.kind === kind);
      return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : refused;
    };

    const { turn } = work;
    const call = merge(work.calls.get(params.toolCall.toolCallId), params.toolCall);
    const request = describeRequest(call, connection.secrets);
    flushText(connection, work, true);
    if (turn.access !== 'write' && (request.command !== undefined || CHANGING_KINDS.includes(string(call.kind)))) {
      turn.onEvent({ type: 'error', text: shorten(`${request.title} was refused: this agent does not have the turn.`) });
      return answer('reject_once');
    }
    if ((request.command?.length ?? 0) > MAX_COMMAND) {
      turn.onEvent({ type: 'error', text: shorten(`${request.title} was refused: the command is too long to check.`) });
      return answer('reject_once');
    }

    const stop = AbortSignal.any([work.over.signal, cancelled]);
    const { promise: stopped, resolve: end } = Promise.withResolvers<'stopped'>();
    const onStop = () => end('stopped');
    stop.addEventListener('abort', onStop, { once: true });
    // A failing approval screen must not approve anything.
    const asked = Promise.resolve(turn.onPermission(request)).catch(() => 'reject' as const);
    const decision = await Promise.race([asked, stopped]);
    stop.removeEventListener('abort', onStop);
    if (stop.aborted || decision === 'stopped') return refused;
    return answer(decision === 'allow_once' ? 'allow_once' : 'reject_once');
  }

  async function useFile<T>(connection: Connection, sessionId: string, run: (work: Work) => Promise<T>): Promise<T> {
    const { work } = connection;
    if (!work || sessionId !== work.sessionId || work.over.signal.aborted) throw refusal('Files can be used only during a turn.');
    const running = run(work).catch((error: unknown) => {
      if (error instanceof RequestError) throw error;
      // Node's own message would show the full path, which can be outside what the agent asked for.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') throw new RequestError(NOT_FOUND, 'The file does not exist.');
      throw refusal(`The file can't be used (${code ?? 'unknown error'}).`);
    });
    work.files.add(running);
    try {
      return await running;
    } finally {
      work.files.delete(running);
    }
  }
}

/** Shows what the agent has said so far as one message. */
function flushText({ secrets }: Connection, work: Work, whole: boolean): void {
  const text = redact(work.text, secrets);
  // The hub token can arrive in pieces, so its possible start waits for the rest.
  const keep = whole ? 0 : Math.max(...secrets.map((secret) => secret.length));
  work.text = keep ? text.slice(-keep) : '';
  const shown = keep ? text.slice(0, -keep) : text;
  if (shown.trim()) work.turn.onEvent({ type: 'text', text: shown });
}

/** Turns lines into protocol messages. The SDK's own reader logs what it can't read, and that text comes from the agent. */
/**
 * An agent's report of its account, as limits. The protocol calls this experimental, so nothing about its shape
 * is taken for granted. Meters without a figure are left out: the hub never estimates.
 */
function readQuota(quota: unknown, secrets: string[]): Usage['limits'] {
  const list = (value: unknown) => (Array.isArray(value) ? value.slice(0, 20).map(record) : []);
  const pools = list(record(quota).pools);
  // A comma marks a limit that doesn't stop the whole account.
  const words = (value: unknown) => shorten(redact(string(value), secrets), 40).replaceAll(',', '');
  return pools.flatMap((pool) => {
    const label = (meter: string) => (pools.length > 1 ? `${meter || 'Limit'}, ${words(pool.label) || words(pool.poolId)}` : meter || words(pool.label) || 'Limit');
    const limits = list(pool.meters).flatMap((meter) => {
      const { usedPercent, used, limit, remaining, status } = meter;
      const isShare = isCount(limit) && limit > 0;
      const percent = isCount(usedPercent) ? usedPercent
        : isShare && isCount(used) ? (used / limit) * 100
        : isShare && isCount(remaining) ? (1 - remaining / limit) * 100
        : status === 'exceeded' ? 100 : null;
      if (percent === null) return [];
      const resetsAt = Date.parse(string(meter.resetsAt));
      return [{ label: label(words(meter.label) || words(meter.meterId)), usedPercent: percent, resetsAt: Number.isNaN(resetsAt) ? null : resetsAt }];
    });
    const isMissing = pool.state === 'exhausted' && !limits.some(({ usedPercent }) => usedPercent >= 100);
    return isMissing ? [...limits, { label: label('Allowance'), usedPercent: 100, resetsAt: null }] : limits;
  });
}

function createStream({ write, onUpdate, onQuota, fail }: {
  write(text: string): void;
  onUpdate(sessionId: string, update: SessionUpdate): void;
  onQuota(quota: unknown): void;
  fail(problem: string): void;
}) {
  const asked = new Set<unknown>();
  let junk = 0;
  let size = 0;
  let messages!: ReadableStreamDefaultController<AnyMessage>;
  const readable = new ReadableStream<AnyMessage>(
    { start: (controller) => void (messages = controller) },
    { highWaterMark: MAX_WAITING, size: () => size },
  );
  const writable = new WritableStream<AnyMessage>({
    write(message) {
      if ('method' in message && 'id' in message) asked.add(message.id);
      write(`${JSON.stringify(message)}\n`);
    },
  });

  function read(line: string): void {
    if (!line.trim()) return;
    if (line.length >= MAX_LINE_LENGTH) return fail('sent a message that is too long.');
    const message = record(parse(line));
    const isCall = typeof message.method === 'string';
    if (!isCall && !asked.delete(message.id)) {
      if (++junk > MAX_JUNK_LINES) fail('does not answer in the Agent Client Protocol. Check the arguments in its definition.');
      return;
    }
    if (message.method === methods.client.session.update) {
      const { sessionId, update } = record(message.params);
      if (typeof sessionId === 'string') onUpdate(sessionId, record(update) as SessionUpdate);
      return;
    }
    if (message.method === QUOTA_UPDATE) return onQuota(message.params);
    size = line.length;
    try {
      messages.enqueue(message as AnyMessage);
    } catch {
      // The connection was closed while the agent was still talking.
      return;
    }
    if (messages.desiredSize !== null && messages.desiredSize < 0) fail('sent messages faster than the hub can handle.');
  }

  return { readable, writable, read };
}

/** Later reports about a tool call hold only what changed. */
function merge(earlier: Partial<ToolCallUpdate> | undefined, update: Partial<ToolCallUpdate>): Partial<ToolCallUpdate> {
  return { ...earlier, ...Object.fromEntries(Object.entries(update).filter(([, value]) => value !== null && value !== undefined)) };
}

function describeRequest(call: Partial<ToolCallUpdate>, secrets: string[]): PermissionRequest {
  const request: PermissionRequest = { title: shorten(redact(string(call.title) || 'Use a tool', secrets)) };
  if (string(call.kind)) request.kind = string(call.kind);
  const command = commandOf(record(call.rawInput));
  if (command) request.command = redact(command, secrets);
  const places = [
    ...(Array.isArray(call.locations) ? call.locations : []),
    ...(Array.isArray(call.content) ? call.content.filter((item) => item.type === 'diff') : []),
  ];
  const paths = [...new Set(places.map(({ path }) => string(path)).filter(Boolean))];
  if (paths.length > 0) request.paths = paths.map((path) => redact(path, secrets));
  return request;
}

/** The protocol leaves a tool's input to the agent. These are the usual shapes: a line, or a program with arguments. */
function commandOf({ command, args }: Record<string, unknown>): string {
  const words = [...(Array.isArray(command) ? command : [command]), ...(Array.isArray(args) ? args : [])].filter((word) => typeof word === 'string');
  if (words.length <= 1) return words[0] ?? '';
  return words.map((word) => (/^[^\s"']+$/.test(word) ? word : JSON.stringify(word))).join(' ');
}

const refusal = (message: string) => new RequestError(INVALID_PARAMS, message);

const RESERVED = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)$/i;
/** Files that hold a token or a server's login, wherever they are in the project. */
const CONNECTION_FILES = ['.mcp.json', 'mcp.json', 'mcp_config.json'];

/**
 * Turns the agent's path into names below the project folder. Looks only at the text, so that a
 * network path is never contacted.
 */
function projectNames(folders: string[], path: string): string[] {
  const outside = () => refusal('Only files inside the project folder can be used.');
  if (!/^[a-z]:[\\/]/i.test(path)) throw outside();
  if (path.split(/[\\/]/).includes('..')) throw outside();
  const names = folders
    .map((folder) => relative(folder, path))
    .find((way) => way !== '' && !isAbsolute(way) && way.split(sep)[0] !== '..')
    ?.split(sep);
  if (!names) throw outside();
  for (const name of names) {
    if (/[<>:"|?*\x00-\x1f]|[. ]$/.test(name)) throw refusal('The path contains a name that Windows would change.');
    if (RESERVED.test(name.split('.')[0]!.trimEnd())) throw refusal('The path contains a name that Windows reserves for a device.');
  }
  const lower = names.map((name) => name.toLowerCase());
  if (
    lower.some((name) => name === '.git' || name === '.hub' || name.startsWith('.env') || CONNECTION_FILES.includes(name)) ||
    `/${lower.join('/')}/`.includes('/.agents/agents/hubworker/')
  ) {
    throw refusal('This file is off limits: it belongs to git or the hub, or can hold secrets.');
  }
  return names;
}

/**
 * Follows no links at all, so nothing outside the project is looked at. Returns the real path of the
 * existing part, and the names that don't exist yet.
 */
async function locate(cwd: string, path: string): Promise<{ full: string; missing: string[] }> {
  let full = await realpath(cwd);
  // The agent may have looked up where the project folder really is.
  const names = projectNames([resolve(cwd), full], path);
  for (const [index, name] of names.entries()) {
    const next = join(full, name);
    const info = await lstat(next).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!info) return { full, missing: names.slice(index) };
    if (info.isSymbolicLink()) throw refusal('The path goes through a link. Use the real path inside the project folder.');
    // A short name such as "GIT~1" stands for another one.
    if ((await realpath(next)).toLowerCase() !== next.toLowerCase()) throw refusal('Use the full name of the file, not a short one.');
    full = next;
  }
  return { full, missing: [] };
}

/** The path may have been swapped for a link since it was checked, so this checks what was really opened. */
async function checkOpened(file: FileHandle, full: string): Promise<void> {
  const [info, real] = await Promise.all([file.stat({ bigint: true }), realpath(full)]);
  const now = await stat(real, { bigint: true });
  if (real.toLowerCase() !== full.toLowerCase() || now.ino !== info.ino || now.dev !== info.dev) {
    throw refusal('The file was replaced while it was being opened. Try again.');
  }
  if (!info.isFile()) throw refusal('This is not a file.');
}

async function readProjectFile({ turn }: Work, params: { path: string; line?: number | null; limit?: number | null }): Promise<{ content: string }> {
  const { full, missing } = await locate(turn.cwd, params.path);
  if (missing.length > 0) throw new RequestError(NOT_FOUND, 'The file does not exist.');
  const file = await open(full, 'r');
  try {
    await checkOpened(file, full);
    if ((await file.stat()).size > MAX_FILE_BYTES) throw refusal('The file is too large to read this way.');
    const content = await file.readFile('utf8');
    if (params.line == null && params.limit == null) return { content };
    const from = Math.max(0, (params.line ?? 1) - 1);
    const lines = content.split(/(?<=\n)/);
    return { content: lines.slice(from, params.limit == null ? undefined : from + params.limit).join('') };
  } finally {
    await file.close();
  }
}

async function writeProjectFile(work: Work, params: { path: string; content: string }): Promise<Record<string, never>> {
  const { turn } = work;
  const checkAccess = () => {
    if (work.over.signal.aborted) throw refusal('The turn is over.');
    if (turn.access !== 'write') throw refusal('Only the agent that has the turn can change files.');
  };
  checkAccess();
  const bytes = Buffer.from(params.content);
  if (bytes.length > MAX_FILE_BYTES) throw refusal('The file is too large to write this way.');
  let { full, missing } = await locate(turn.cwd, params.path);
  while (missing.length > 1) {
    checkAccess();
    await mkdir(join(full, missing[0]!)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    // Checked again from the start, because the new folder could be a link by now.
    ({ full, missing } = await locate(turn.cwd, params.path));
  }
  checkAccess();
  const isNew = missing.length === 1;
  if (isNew) full = join(full, missing[0]!);
  // Neither way empties a file before the last checks.
  const file = await open(full, isNew ? 'wx' : 'r+');
  try {
    await checkOpened(file, full);
    checkAccess();
    let written = 0;
    while (written < bytes.length) written += (await file.write(bytes, written, bytes.length - written, written)).bytesWritten;
    await file.truncate(bytes.length);
  } finally {
    await file.close();
  }
  return {};
}

function parse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const string = (value: unknown): string => (typeof value === 'string' ? value : '');
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const seconds = (ms: number) => `${Math.round(ms / 100) / 10} seconds`;

function shorten(text: string, limit = MAX_EVENT_LINE): string {
  const line = limit === MAX_EVENT_LINE ? text.replace(/\s+/g, ' ').trim() : text.trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}
