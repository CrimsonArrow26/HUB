import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  AUTO_MODEL, HubError, type Agent, type AgentStatus, type HubEvent, type PendingMessage, type Task, type TurnStatus,
} from '../shared/types.ts';
import type { AgentAdapter, PermissionDecision, PermissionRequest, TurnEvent, TurnResult } from './adapters/types.ts';
import type { Folder } from './folder.ts';
import { createMessages } from './messages.ts';
import { buildPrompt, RULES_FILES } from './prompt.ts';
import { createRooms, type Ctx } from './rooms.ts';
import { effortFor, levelNeeded, modelFor } from './router.ts';
import { createTasks, roleFor } from './tasks.ts';
import { createUsage, type Adapters } from './usage.ts';

export type Readiness =
  /** An agent with its own permissions can change files at any time, so it only runs while it has the folder. */
  | { ok: true; ownPermissions?: boolean }
  | { ok: false; reason: string };

export type SchedulerOptions = {
  adapters: Adapters;
  /** The models known for a product, for agents whose model is `auto`. */
  models?(platform: string): Parameters<typeof modelFor>[0];
  folder: Pick<Folder, 'isOpen' | 'holder' | 'waiting' | 'take' | 'release' | 'next'>;
  /** The hub's address, once it listens. */
  hubUrl(): string;
  /** Makes a new token. Called once per agent, because it ends the earlier one. */
  issueToken(agentId: string): string;
  /** Asked before each start. By default, every agent may. */
  mayStart?(agent: Agent, adapter: AgentAdapter): Promise<Readiness>;
  /** `signal` ends with the model turn. By default, nothing is allowed. */
  onPermission?(agentId: string, request: PermissionRequest, options: { signal: AbortSignal }): Promise<PermissionDecision>;
  /** Ends every command the agent runs, before its files are saved. */
  stopCommands?(agentId: string): Promise<void>;
  /** Whether something the agent started will send it a message, such as a command waiting for the owner. */
  isWaiting?(agentId: string): boolean;
  /** How long an agent may go on after handing on the folder. */
  graceMs?: number;
};

export type Scheduler = {
  /** Cleans up after a crash, then starts agents that have work. */
  start(): void;
  /** Keeps leases alive, stops turns that take too long and tries failed ones again. Call it every 30 seconds, before `tasks.expire`. */
  tick(): void;
  /** Looks whether the agent has something to do. The hub's own events do this already. */
  poke(agentId: string): void;
  /** Takes the agent out of work: ends its turn, frees its task and saves its unfinished files. For the owner. */
  halt(agentId: string, status: Extract<AgentStatus, 'paused' | 'stopped'>, reason?: string): Promise<void>;
  /** Puts a paused, failed or stopped agent back to work. For the owner. */
  resume(agentId: string): Agent;
  /** Ends the model turn and settles once the agent can't change files any more. For the folder's `stopAgent`. */
  stopTurn(agentId: string): Promise<void>;
  /** Ends all turns and starts no more. Call it before the server and the database close. */
  close(): Promise<void>;
};

const MAX_FAILURES = 3;
const RETRY_MS = 30_000;
const GRACE_MS = 15_000;
/** Turns an agent may end without handing on its task, before the lease is left to run out. */
const MAX_UNFINISHED = 2;
const MAX_OUTPUT_CHARACTERS = 16 * 1024;
const WRITING: Task['status'][] = ['ready', 'in_progress', 'testing'];

/** Why the hub ended a turn. */
type Stop = 'stopped' | 'handed on' | 'too long';
type Run = {
  agentId: string;
  roomId: string;
  /** Set once the model turn has started. */
  turn?: { id: string; folderTurn?: number; startedAt: number; timeoutMs: number; messageThrough: number | null };
  stop: AbortController;
  /** Something happened while the hub was deciding, so it must look again. */
  isOutdated?: boolean;
  why?: Stop;
  grace?: NodeJS.Timeout;
  done: Promise<void>;
};
type Start = { task?: Task; claim: boolean; folderTurn?: number; reminder: boolean };

export function createScheduler(ctx: Ctx, options: SchedulerOptions): Scheduler {
  const { db, events, now, newId } = ctx;
  const { adapters, folder, mayStart = async (): Promise<Readiness> => ({ ok: true }), onPermission, stopCommands = async () => {}, isWaiting = () => false, graceMs = GRACE_MS } = options;
  const rooms = createRooms(ctx);
  const messages = createMessages(ctx);
  const tasks = createTasks(ctx);
  const usage = createUsage(ctx);

  const insertTurn = db.sql.prepare(
    "INSERT INTO turns (id, room_id, agent_id, status, message_through, started_at) VALUES (?, ?, ?, 'running', ?, ?)",
  );
  const endTurn = db.sql.prepare('UPDATE turns SET status = ?, error = ?, ended_at = ? WHERE id = ?');
  const selectTurn = db.sql.prepare(`
    SELECT id, room_id AS roomId, agent_id AS agentId, status, error, started_at AS startedAt, ended_at AS endedAt FROM turns WHERE id = ?
  `);
  const selectRunning = db.sql.prepare("SELECT id FROM turns WHERE status = 'running'");
  const countTurn = db.sql.prepare('UPDATE rooms SET turns_used = turns_used + 1 WHERE id = ?');
  const selectSession = db.sql.prepare('SELECT session_id AS sessionId, failed_turns AS failures FROM agents WHERE id = ?');
  const setSession = db.sql.prepare('UPDATE agents SET session_id = ? WHERE id = ?');
  const setFailures = db.sql.prepare('UPDATE agents SET failed_turns = ? WHERE id = ?');

  /** Agents being started or in a turn. */
  const runs = new Map<string, Run>();
  const tokens = new Map<string, string>();
  const retryAt = new Map<string, number>();
  /** Turns that ended without handing on the task, for one claim of it. */
  const unfinished = new Map<string, { claim: string; count: number }>();
  const roomsToCheck = new Set<string>();
  let isOn = false;
  let checking: NodeJS.Immediate | undefined;
  let unsubscribe = () => {};

  // --- Noticing work ---

  function check(roomId: string): void {
    if (!isOn) return;
    roomsToCheck.add(roomId);
    // Later, so that everything the current change brings is there, and the caller isn't held up.
    checking ??= setImmediate(() => {
      checking = undefined;
      const due = [...roomsToCheck];
      roomsToCheck.clear();
      for (const id of due) attempt('Starting agents', () => checkRoom(id));
    });
  }

  function onEvent({ roomId, type, data }: HubEvent): void {
    if (type === 'turn.output' || type === 'run.output' || type === 'note.added') return;
    if (type === 'folder_turn.updated') endGrace(roomId);
    if (type === 'room.updated' && (data.room as { pausedReason: string | null }).pausedReason === null && folder.isOpen(roomId)) {
      folder.next(roomId).catch((error: unknown) => report('Passing the folder on', error));
    }
    check(roomId);
  }

  function checkRoom(roomId: string): void {
    const room = rooms.get(roomId);
    if (room.pausedReason !== null) return;
    if (room.messagesWithoutProgress > room.messageLimit) {
      const reason = `Agents sent each other ${room.messagesWithoutProgress} messages without moving a task on. Read them, then resume the room.`;
      return void rooms.setPaused(roomId, reason);
    }
    for (const { id } of rooms.agents(roomId)) consider(id);
  }

  function consider(agentId: string): void {
    const current = runs.get(agentId);
    if (current && !current.turn) current.isOutdated = true;
    if (!isOn || current || !isFree(agentId)) return;
    const { roomId } = rooms.agent(agentId);
    const run: Run = { agentId, roomId, stop: new AbortController(), done: Promise.resolve() };
    // Taken at once, so that two events can't start the same agent twice.
    runs.set(agentId, run);
    run.done = (async () => {
      try {
        const start = await choose(run);
        if (start) await play(run, start);
      } catch (error) {
        report(`A turn of agent ${agentId}`, error);
      } finally {
        clearTimeout(run.grace);
        runs.delete(agentId);
        // Something may have come in during the turn, or be waiting for it to end.
        if (run.turn || run.isOutdated) check(roomId);
      }
    })();
  }

  /** Whether the agent could work now. Says nothing about whether there is work. */
  function isFree(agentId: string): boolean {
    const agent = rooms.agent(agentId);
    return (
      agent.mode === 'hub' && agent.status === 'idle' && agent.limitedUntil === null && (retryAt.get(agentId) ?? 0) <= now() &&
      rooms.get(agent.roomId).pausedReason === null && folder.isOpen(agent.roomId)
    );
  }

  /** The hub's notices about a task matter only to who holds it. Offers of a task aren't needed: the hub looks at the tasks. */
  function wakes({ direct, from, taskId }: PendingMessage, held: Task | undefined): boolean {
    return direct && (from !== 'hub' || taskId === null || taskId === held?.id);
  }

  // --- Deciding what the turn is for ---

  /** Null if there is nothing to do, or if it has to wait. */
  async function choose(run: Run): Promise<Start | null> {
    const { agentId, roomId } = run;
    const held = tasks.held(agentId);
    const isWoken = () => messages.pending(agentId).some((message) => wakes(message, tasks.held(agentId)));
    if (!held && !isWoken() && tasks.claimable(agentId).length === 0) return null;
    if (held && !isWoken() && (isWaiting(agentId) || hasGivenUp(agentId, held))) return null;

    const agent = rooms.agent(agentId);
    const adapter = adapters.get(agent.platform);
    const ready: Readiness = adapter ? await mayStart(agent, adapter) : { ok: false, reason: `The hub doesn't know how to start "${agent.platform}".` };
    if (run.stop.signal.aborted || !isFree(agentId)) return null;
    if (!ready.ok) {
      standDown(agent, 'paused', ready.reason);
      return null;
    }

    const choices = held ? [held] : tasks.claimable(agentId);
    const needsFolder = (task: Task) => ready.ownPermissions === true || WRITING.includes(task.status);
    let folderTurn = holding(agentId);
    let task: Task | undefined;
    if (folderTurn !== undefined) {
      const { taskId } = folder.holder(roomId)!;
      task = choices.find(({ id }) => id === taskId);
      if (!task && (taskId !== null || !ready.ownPermissions || !isWoken())) {
        await giveBack(agentId);
        folderTurn = undefined;
      }
    }
    // Work that needs no folder comes first, because it holds nobody up.
    task ??= choices.find((choice) => !needsFolder(choice));
    if (!task && folderTurn === undefined) {
      // An agent that can't be stopped from editing needs the folder even to answer a question.
      const wanted = choices[0]?.id ?? (ready.ownPermissions ? null : undefined);
      if (wanted !== undefined) {
        if (!folder.waiting(roomId).some((entry) => entry.agentId === agentId)) {
          const taken = await folder.take(agentId, wanted);
          if ('turn' in taken) folderTurn = taken.turn;
        } else {
          folderTurn = holding(agentId);
        }
        // It may have asked earlier, for something else.
        if (folderTurn !== undefined) task = choices.find(({ id }) => id === folder.holder(roomId)?.taskId);
      }
    }
    if (ready.ownPermissions && folderTurn === undefined) return null;
    if (!task && !isWoken()) {
      if (folderTurn !== undefined) await giveBack(agentId);
      return null;
    }
    if (folderTurn === undefined && folder.waiting(roomId).some((entry) => entry.agentId === agentId)) {
      // It can't use the folder during this turn, so it asks again afterwards instead of holding up the others.
      await folder.release(agentId);
    }
    // The last one to have the folder may still be finishing its answer. The end of its turn starts another look.
    if (folderTurn !== undefined && [...runs.values()].some((other) => other !== run && other.roomId === roomId && other.turn?.folderTurn !== undefined)) return null;
    if (run.stop.signal.aborted || !isFree(agentId) || holding(agentId) !== folderTurn) return null;
    const reminder = task !== undefined && unfinished.get(agentId)?.claim === claimOf(task);
    return { task, claim: task !== undefined && task.id !== held?.id, folderTurn, reminder };
  }

  const claimOf = (task: Task) => `${task.id}:${task.lease}`;

  function hasGivenUp(agentId: string, held: Task): boolean {
    const entry = unfinished.get(agentId);
    return entry?.claim === claimOf(held) && entry.count >= MAX_UNFINISHED;
  }

  function holding(agentId: string): number | undefined {
    const holder = folder.holder(rooms.agent(agentId).roomId);
    return holder?.agentId === agentId && !holder.ending ? holder.turn : undefined;
  }

  // --- One turn ---

  async function play(run: Run, start: Start): Promise<void> {
    const { agentId, roomId } = run;
    const agent = rooms.agent(agentId);
    const adapter = adapters.get(agent.platform)!;
    const begun = begin(run, start);
    if (!begun) return;
    const { prompt, task, sessionId, failures } = begun;
    const turn = run.turn!;

    const over = new AbortController();
    let result: TurnResult;
    try {
      result = await adapter.runTurn({
        agentId, sessionId, prompt, cwd: rooms.get(roomId).projectPath, access: task && turn.folderTurn !== undefined ? 'write' : 'read',
        model: agent.model === AUTO_MODEL ? autoModel(agent, task, failures) : (agent.model ?? undefined), effort: effortFor(agent.effort, task?.size ?? null),
        hubUrl: options.hubUrl(), token: tokenOf(agentId), signal: run.stop.signal,
        onEvent: (event) => {
          if (!over.signal.aborted) attempt('Recording what an agent did', () => record(run, event));
        },
        onPermission: async (request) => {
          if (!onPermission || over.signal.aborted) return 'reject';
          return onPermission(agentId, request, { signal: AbortSignal.any([over.signal, run.stop.signal]) });
        },
      });
    } catch (error) {
      report(`Running ${agent.name}`, error);
      result = { ok: false, kind: 'other', error: 'The hub could not run this agent. The hub\'s own window shows the details.' };
    }
    over.abort();
    clearTimeout(run.grace);
    if (db.sql.isOpen) await finish(run, result);
  }

  /** Questions get a standard model. After a failure the product's default gets a try, because the account may lack the other one. */
  function autoModel({ platform, level }: Agent, task: Task | undefined, failures: number): string | undefined {
    if (failures > 0) return undefined;
    return modelFor(options.models?.(platform) ?? [], task ? levelNeeded(roleFor(task.status), task.size) : 'standard', level);
  }

  function begin(run: Run, { task: chosen, claim, folderTurn, reminder }: Start) {
    const { agentId, roomId } = run;
    return db.tx(() => {
      const room = rooms.get(roomId);
      if (room.turnsUsed >= room.turnLimit) {
        rooms.setPaused(roomId, `Agents have used all ${room.turnLimit} turns for this goal. Resume the room to allow ${room.turnLimit} more.`);
        return null;
      }
      let task = chosen;
      if (task && claim) {
        try {
          tasks.claim(agentId, task.id);
        } catch (error) {
          if (error instanceof HubError) return null;
          throw error;
        }
        task = tasks.get(task.id);
      }
      const { text, messageThrough } = buildPrompt({
        agent: rooms.agent(agentId), room, agents: rooms.agents(roomId), messages: messages.pending(agentId), task,
        rulesFiles: RULES_FILES.filter((file) => existsSync(join(room.projectPath, file))),
        canEdit: task !== undefined && folderTurn !== undefined, isReminder: reminder,
      });
      const turn = { id: newId(), folderTurn, startedAt: now(), timeoutMs: room.turnTimeoutMs, messageThrough };
      countTurn.run(roomId);
      insertTurn.run(turn.id, roomId, agentId, messageThrough, turn.startedAt);
      rooms.setAgentStatus(agentId, 'working');
      tasks.renew(agentId);
      announce(turn.id);
      run.turn = turn;
      const { sessionId, failures } = selectSession.get(agentId) as { sessionId: string | null; failures: number };
      return { prompt: text, task, sessionId: sessionId ?? undefined, failures };
    });
  }

  function record({ agentId, roomId, turn }: Run, event: TurnEvent): void {
    if (event.type === 'usage') return usage.recordTurn(agentId, event.usage);
    const text = event.text.length > MAX_OUTPUT_CHARACTERS ? `${event.text.slice(0, MAX_OUTPUT_CHARACTERS)}…` : event.text;
    events.append(roomId, 'turn.output', { turnId: turn!.id, agentId, kind: event.type, text });
  }

  async function finish(run: Run, result: TurnResult): Promise<void> {
    const { agentId, roomId, why } = run;
    const { id, messageThrough, timeoutMs } = run.turn!;
    // An agent that has handed on its work was only stopped from saying more.
    const isOk = result.ok || why === 'handed on';
    db.tx(() => {
      const error = isOk || result.ok ? null : why === 'too long' ? `The turn took longer than ${Math.round(timeoutMs / 60_000)} minutes.` : result.error;
      const status: TurnStatus = isOk ? 'ok' : why === 'stopped' ? 'interrupted' : 'failed';
      endTurn.run(status, error, now(), id);
      if (!result.ok && result.kind === 'session_lost') setSession.run(null, agentId);
      else if (result.sessionId) setSession.run(result.sessionId, agentId);
      if (status === 'ok') {
        setFailures.run(0, agentId);
        retryAt.delete(agentId);
        if (messageThrough !== null) messages.ack(agentId, messageThrough);
        countUnfinished(agentId);
      }
      announce(id);
      if (status === 'failed') fail(agentId, result.ok || why === 'too long' ? 'other' : result.kind, error!);
      // The owner, or a failure, may have given it another status by now.
      if (rooms.agent(agentId).status === 'working') rooms.setAgentStatus(agentId, 'idle');
    });
    // For example after planning with its own permissions, or when its task was blocked.
    const turn = holding(agentId);
    if (turn !== undefined && tasks.held(agentId)?.id !== folder.holder(roomId)!.taskId) await giveBack(agentId);
  }

  function countUnfinished(agentId: string): void {
    const held = tasks.held(agentId);
    if (!held) return void unfinished.delete(agentId);
    const claim = claimOf(held);
    const before = unfinished.get(agentId);
    unfinished.set(agentId, { claim, count: before?.claim === claim ? before.count + 1 : 1 });
  }

  /** Call inside `db.tx`. */
  function fail(agentId: string, kind: Extract<TurnResult, { ok: false }>['kind'], error: string): void {
    const agent = rooms.agent(agentId);
    // With a known reset time, the hub starts it again by itself, and usage has told the owner.
    if (kind === 'quota' && agent.limitedUntil !== null) return tasks.release(agentId);
    if (kind === 'quota' || kind === 'signed_out') {
      const next = kind === 'quota' ? 'Resume it when its limit has reset.' : 'Sign in to it in its own program, then resume it.';
      return standDown(agent, 'paused', `${error} ${next}`);
    }
    const failures = (selectSession.get(agentId) as { failures: number }).failures + 1;
    setFailures.run(failures, agentId);
    if (failures >= MAX_FAILURES) return standDown(agent, 'failed', `${MAX_FAILURES} turns in a row failed. The last error: ${error}`);
    // A lost session is replaced by a new one, which can start at once.
    retryAt.set(agentId, kind === 'session_lost' ? 0 : now() + RETRY_MS * failures);
  }

  /** Gives the agent's work to others and tells the owner. Its messages stay for when it is back. */
  function standDown({ id, roomId, name }: Agent, status: 'paused' | 'failed', reason: string): void {
    db.tx(() => {
      rooms.setAgentStatus(id, status, reason);
      tasks.release(id);
      tasks.route(roomId);
      messages.send({ roomId, from: 'hub', to: 'user', text: `${name} ${status === 'failed' ? 'has failed' : 'is paused'}. ${reason}` });
    });
    giveBack(id).catch((error: unknown) => report(`Saving the work of ${name}`, error));
    letGo(id);
  }

  /** Saves the agent's unfinished files and passes the folder on. */
  async function giveBack(agentId: string): Promise<void> {
    await stopCommands(agentId);
    await folder.release(agentId);
  }

  /** Ends what the product keeps running between turns. */
  function letGo(agentId: string): void {
    adapters.get(rooms.agent(agentId).platform)?.release(agentId).catch((error: unknown) => report('Closing an agent', error));
  }

  // --- Ending turns early ---

  function stopRun(run: Run, why: Stop): Promise<void> {
    if (!run.stop.signal.aborted) {
      run.why = why;
      run.stop.abort();
    }
    return run.done;
  }

  /** An agent that has handed on the folder gets a moment to end by itself, which keeps its session in order. */
  function endGrace(roomId: string): void {
    for (const run of runs.values()) {
      if (run.roomId !== roomId || run.turn?.folderTurn === undefined || run.grace) continue;
      if (folder.holder(roomId)?.turn === run.turn.folderTurn) continue;
      run.grace = setTimeout(() => void stopRun(run, 'handed on'), graceMs);
    }
  }

  // --- Small helpers ---

  function announce(turnId: string): void {
    const turn = { ...selectTurn.get(turnId) } as { roomId: string };
    events.append(turn.roomId, 'turn.updated', { turn });
  }

  function tokenOf(agentId: string): string {
    let token = tokens.get(agentId);
    if (!token) tokens.set(agentId, (token = options.issueToken(agentId)));
    return token;
  }

  function report(what: string, error: unknown): void {
    // After closing, a late answer from an agent has nowhere to go.
    if (db.sql.isOpen) console.error(`${what} failed:`, error);
  }

  function attempt(what: string, run: () => void): void {
    try {
      run();
    } catch (error) {
      report(what, error);
    }
  }

  return {
    start() {
      db.tx(() => {
        for (const { id } of selectRunning.all()) {
          endTurn.run('interrupted', 'The hub stopped during this turn.', now(), String(id));
          announce(String(id));
        }
        for (const agent of rooms.list().flatMap((room) => rooms.agents(room.id))) {
          if (agent.mode === 'hub' && agent.status === 'working') rooms.setAgentStatus(agent.id, 'idle');
        }
      });
      isOn = true;
      unsubscribe = events.subscribe(onEvent);
      for (const { id } of rooms.list()) check(id);
    },
    tick() {
      if (!isOn) return;
      for (const run of runs.values()) {
        if (!run.turn) continue;
        if (run.turn.startedAt + run.turn.timeoutMs <= now()) void stopRun(run, 'too long');
        else tasks.renew(run.agentId);
      }
      for (const { id: roomId } of rooms.list()) {
        if (folder.isOpen(roomId)) {
          // Waiting for the folder isn't the agent's fault, so it loses neither its lease nor its offer.
          const queue = folder.waiting(roomId).map(({ agentId }) => agentId);
          for (const agentId of queue) tasks.renew(agentId);
          tasks.restartWaits(queue.flatMap((agentId) => tasks.claimable(agentId).map((task) => task.id)));
        }
        check(roomId);
      }
    },
    poke: (agentId) => check(rooms.agent(agentId).roomId),
    async halt(agentId, status, reason) {
      const { roomId, name } = db.tx(() => {
        const agent = rooms.setAgentStatus(agentId, status, reason ?? null);
        tasks.release(agentId);
        tasks.route(agent.roomId);
        return agent;
      });
      const run = runs.get(agentId);
      if (run) await stopRun(run, 'stopped');
      await giveBack(agentId);
      letGo(agentId);
      if (holding(agentId) !== undefined) throw new HubError('conflict', `${name} has stopped, but its unfinished work could not be saved. The room says why.`);
      check(roomId);
    },
    resume(agentId) {
      return db.tx(() => {
        const { status, roomId, name, isRemoved } = rooms.agent(agentId);
        if (isRemoved) throw new HubError('conflict', `${name} was removed from this room. Add a new agent instead.`);
        if (status === 'idle' || status === 'working') return rooms.agent(agentId);
        setFailures.run(0, agentId);
        retryAt.delete(agentId);
        unfinished.delete(agentId);
        const agent = rooms.setAgentStatus(agentId, 'idle');
        tasks.route(roomId);
        return agent;
      });
    },
    async stopTurn(agentId) {
      const run = runs.get(agentId);
      // One without a turn yet can't have changed anything, and may be waiting for the folder, which waits for this.
      if (run?.turn) await stopRun(run, 'stopped');
      else run?.stop.abort();
    },
    async close() {
      isOn = false;
      unsubscribe();
      if (checking) clearImmediate(checking);
      await Promise.all([...runs.values()].map((run) => stopRun(run, 'stopped')));
    },
  };
}
