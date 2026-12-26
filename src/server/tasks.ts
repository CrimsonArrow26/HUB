import {
  AUTO_MODEL, HubError, type Agent, type Role, type Size, type Task, type TaskStatus, type Verdict,
} from '../shared/types.ts';
import { createLimits } from './limits.ts';
import { createMessages } from './messages.ts';
import { createNotes, localTime } from './notes.ts';
import { checkText, createRooms, JOINED_AWAKE_MS, type Ctx } from './rooms.ts';
import { largerSize, levelNeeded, pickAgent, pickHelper, type Candidate, type Choice } from './router.ts';

/** A piece of a task that the planner splits off. */
export type Part = {
  title: string;
  plan: string;
  size: Size;
  /** Whether it must be done before the task is built, or waits for the task. */
  when: 'before' | 'after';
};

export type Tasks = {
  /** Who answers a message to the whole room: a planner if one can, and the agent that answered last among equals. Null if nobody can now. */
  speaker(roomId: string): Agent | null;
  /** `createdBy` is 'user' or an agent id. */
  create(task: {
    roomId: string;
    title: string;
    detail: string;
    dependsOn?: string[];
    /** A suggestion; the planner decides. */
    size?: Size;
    createdBy: string;
  }): Task;
  get(taskId: string): Task;
  list(roomId: string): Task[];
  /** Tasks the agent can claim right now. Empty while it holds one, the room is paused or its limit is reached. */
  claimable(agentId: string): Task[];
  /** The one task the agent holds with a lease that hasn't run out. */
  held(agentId: string): Task | undefined;
  /**
   * Picks an agent for every stage that waits for one, and tells those picked. A choice that is still the best
   * stays, without another message. Call it after a change to the room's agents: one was added, paused, resumed,
   * failed or got another level, or its usage limit was reached or ended.
   */
  route(roomId: string): void;
  /** For the owner only; the caller checks that. The choice stays until the stage ends. */
  assign(taskId: string, agentId: string): Task;
  /** Gives agents the full time to claim again: for these tasks, or for all when the hub starts. */
  restartWaits(taskIds?: string[]): void;
  /** Sends a read-only question to a free light or standard agent and returns that agent, or null if none is free. */
  askHelper(agentId: string, question: string, taskId?: string): Agent | null;
  claim(agentId: string, taskId: string): { lease: number };
  /** Frees the task the agent holds, as if its lease had run out. */
  release(agentId: string): void;
  /** Extends the agent's lease if it hasn't run out. */
  renew(agentId: string): void;
  /**
   * Without a size, the suggested one stays, or else `standard`. Each part becomes a task that is ready to build.
   * A new plan replaces the parts of the last one that nobody has started: they become `cancelled`. Parts that
   * were started stay, so `parts` lists only what is still missing.
   */
  submitPlan(
    agentId: string, taskId: string, lease: number, plan: string, split?: { size?: Size; parts?: Part[] },
  ): Task & { partIds: string[] };
  /** The commit is null if the task needed no change to any file. */
  submit(agentId: string, taskId: string, lease: number, work: { commit: string | null; summary: string }): Task;
  finishCheck(agentId: string, taskId: string, lease: number, verdict: Verdict, notes: string): Task;
  /** The reason goes to the planner who is picked next. */
  returnToPlanner(agentId: string, taskId: string, lease: number, reason: string): Task;
  block(agentId: string, taskId: string, lease: number, reason: string): Task;
  /** For the owner only; the caller checks that. */
  reopen(taskId: string): Task;
  /** Frees tasks whose lease has run out and returns their ids. Also moves on stages that nobody claimed in time. */
  expire(): string[];
};

const LEASE_MS = 10 * 60 * 1000;
/** How long an agent has to claim a stage before another is picked. */
const CLAIM_MS = 5 * 60 * 1000;
const SEND_BACKS_PER_SIZE = 2;
/** Together with the task's own plan, these fit in one request. */
const MAX_PARTS = 6;
const MAX_PART_PLAN_KB = 4;
/** Unanswered questions one agent may have. A question stops counting after `QUESTION_MS`. */
const MAX_OPEN_QUESTIONS = 2;
const QUESTION_MS = 10 * 60 * 1000;
const MAX_TITLE_LENGTH = 200;
/** Half the message limit, so notes and reasons always fit in the message that passes them on. */
const MAX_TEXT_KB = 16;

const TASK_COLUMNS = `id, room_id AS roomId, title, detail, status, depends_on AS dependsOn, size, part_of AS partOf,
  assigned_to AS assignedTo, assign_reason AS assignReason, assigned_by_owner AS assignedByOwner, assigned_at AS assignedAt,
  offered_at AS offeredAt, passed_over AS passedOver, changes_requested AS changesRequested, send_backs AS sendBacks, lease,
  holder_id AS holderId, lease_expires_at AS leaseExpiresAt, plan, planner_id AS plannerId, builder_id AS builderId,
  commit_sha AS "commit", summary, notes, blocked_reason AS blockedReason, merged_at AS mergedAt, created_by AS createdBy,
  created_at AS createdAt, updated_at AS updatedAt`;

export function createTasks(ctx: Ctx): Tasks {
  const { db, events, now, newId } = ctx;
  const rooms = createRooms(ctx);
  const messages = createMessages(ctx);
  const notes = createNotes(ctx);
  const limits = createLimits(ctx);
  const insertTask = db.sql.prepare(`
    INSERT INTO tasks (id, room_id, title, detail, status, depends_on, size, part_of, plan, planner_id, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const selectTask = db.sql.prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`);
  const selectSpeaker = db.sql.prepare(`
    SELECT agent_id AS agentId FROM deliveries JOIN messages ON id = message_id
    WHERE room_id = ? AND wakes = 1 ORDER BY message_id DESC LIMIT 1
  `);
  const selectTasks = db.sql.prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE room_id = ? ORDER BY rowid`);
  const selectExpired = db.sql.prepare(
    `SELECT ${TASK_COLUMNS} FROM tasks WHERE holder_id IS NOT NULL AND lease_expires_at <= ? ORDER BY rowid`,
  );
  const selectHeld = db.sql.prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE holder_id = ? AND lease_expires_at > ?`);
  const updateTask = db.sql.prepare(`
    UPDATE tasks SET status = ?, depends_on = ?, size = ?, assigned_to = ?, assign_reason = ?, assigned_by_owner = ?,
      assigned_at = ?, offered_at = ?, passed_over = ?, changes_requested = ?, send_backs = ?,
      lease = ?, holder_id = ?, lease_expires_at = ?, plan = ?, planner_id = ?, builder_id = ?, commit_sha = ?, summary = ?, notes = ?, blocked_reason = ?, updated_at = ?
    WHERE id = ?
  `);
  const extendLeases = db.sql.prepare(
    'UPDATE tasks SET lease_expires_at = ? WHERE holder_id = ? AND lease_expires_at > ?',
  );
  const selectWaitingRooms = db.sql.prepare(
    "SELECT DISTINCT room_id AS id FROM tasks WHERE holder_id IS NULL AND status IN ('open', 'ready', 'review', 'testing') ORDER BY room_id",
  );
  const updateWaits = db.sql.prepare('UPDATE tasks SET assigned_at = ? WHERE holder_id IS NULL AND assigned_at IS NOT NULL');
  const updateWait = db.sql.prepare('UPDATE tasks SET assigned_at = ? WHERE id = ? AND holder_id IS NULL AND assigned_at IS NOT NULL');
  const updateLastTask = db.sql.prepare('UPDATE agents SET last_task_at = ? WHERE id = ?');
  const insertNotice = db.sql.prepare('INSERT OR IGNORE INTO owner_notices (room_id, situation) VALUES (?, ?)');
  const selectNotices = db.sql.prepare('SELECT situation FROM owner_notices WHERE room_id = ?');
  const deleteNotice = db.sql.prepare('DELETE FROM owner_notices WHERE room_id = ? AND situation = ?');
  const insertQuestion = db.sql.prepare('INSERT INTO helper_questions (message_id, asker_id, helper_id, asked_at) VALUES (?, ?, ?, ?)');
  const selectOpenQuestions = db.sql.prepare(`
    SELECT asker_id AS asker, helper_id AS helper FROM helper_questions JOIN messages AS question ON question.id = message_id
    WHERE question.room_id = ? AND asked_at > ? AND NOT EXISTS (
      SELECT 1 FROM messages AS answer
      WHERE answer.room_id = question.room_id AND answer.id > question.id AND answer.sender = helper_id AND answer.recipient = asker_id
    )
  `);
  const resetProgress = db.sql.prepare('UPDATE rooms SET messages_without_progress = 0 WHERE id = ?');

  function get(taskId: string): Task {
    const row = selectTask.get(taskId);
    if (!row) throw new HubError('not_found', `There is no task "${taskId}".`);
    return toTask(row);
  }

  /** Another room's task is reported as missing, so agents learn nothing about other rooms. */
  function getInRoom(taskId: string, roomId: string): Task {
    const row = selectTask.get(taskId);
    if (row?.roomId !== roomId) throw new HubError('not_found', `There is no task "${taskId}" in this room.`);
    return toTask(row);
  }

  /** Call inside `db.tx`, with a `task` read in the same transaction. */
  function change(task: Task, changes: Partial<Task>): Task {
    const next: Task = { ...task, ...changes, updatedAt: now() };
    updateTask.run(
      next.status, JSON.stringify(next.dependsOn), next.size, next.assignedTo, next.assignReason, Number(next.assignedByOwner),
      next.assignedAt, next.offeredAt, JSON.stringify(next.passedOver), Number(next.changesRequested), next.sendBacks,
      next.lease, next.holderId, next.leaseExpiresAt, next.plan, next.plannerId, next.builderId, next.commit, next.summary, next.notes, next.blockedReason, next.updatedAt, next.id,
    );
    if (next.status !== task.status) resetProgress.run(next.roomId);
    events.append(next.roomId, 'task.updated', { task: next });
    return next;
  }

  /** The task, if the agent holds it with this lease. */
  function getHeld(agentId: string, taskId: string, lease: number): Task {
    const task = getInRoom(taskId, rooms.agent(agentId).roomId);
    if (task.holderId !== agentId || task.lease !== lease || hasExpired(task, now())) {
      throw new HubError('stale_lease', `You don't hold "${task.title}" with lease ${lease}. Claim it again before updating it.`);
    }
    return task;
  }

  function unfinishedDependencies(task: Task): Task[] {
    return task.dependsOn.map(get).filter((dependency) => dependency.status !== 'done');
  }

  function candidates(agents: Agent[], holders: Set<string>): Candidate[] {
    return agents.filter(({ status }) => status !== 'stopped').map((agent) => {
      const { id, name, platform, roles, level, status, lastTaskAt } = agent;
      const isOut = status === 'paused' || status === 'failed' || status === 'away';
      const state = isOut ? 'out' : status === 'working' || holders.has(id) ? 'busy' : 'free';
      return { id, name, platform, roles, level, isAuto: agent.model === AUTO_MODEL, state, limit: limits.fullest(id), lastTaskAt };
    });
  }

  function holdersOf(tasks: Task[]): Set<string> {
    const at = now();
    return new Set(tasks.flatMap((task) => (task.holderId !== null && !hasExpired(task, at) ? [task.holderId] : [])));
  }

  /** `moveOn` also picks another agent for stages that weren't claimed in time. Call inside `db.tx`. */
  function assignWaiting(roomId: string, moveOn = false): void {
    const room = rooms.get(roomId);
    const agents = rooms.agents(roomId);
    const all = selectTasks.all(roomId).map(toTask);
    const done = new Set(all.filter((task) => task.status === 'done').map((task) => task.id));
    const holders = holdersOf(all);
    const known = candidates(agents, holders);
    /** What keeps stages waiting now. The owner hears about each once, until it is over. */
    const situations = new Set<string>();

    for (const task of all) {
      const stage = stages[task.status];
      if (!stage || task.holderId !== null) continue;
      if (task.status === 'ready' && !task.dependsOn.every((id) => done.has(id))) continue;

      const owners = task.assignedByOwner ? agents.find((agent) => agent.id === task.assignedTo) : undefined;
      const changes: Partial<Task> = {};
      if (!owners || owners.status === 'stopped') {
        const late = moveOn && room.pausedReason === null && task.assignedAt !== null && task.assignedAt + CLAIM_MS <= now();
        const { choice, passedOver, excused } = choose(task, stage.role, agents, known, holders, late);
        if (choice.agentId === null) {
          const until = choice.waitUntil === null ? '' : ` It waits until ${localTime(choice.waitUntil)}.`;
          const assignReason = choice.reason + until;
          if (task.assignedTo !== null || task.assignReason !== assignReason) change(task, { ...noAssignment, passedOver, assignReason });
          const hasRole = agents.some((agent) => agent.status !== 'stopped' && agent.roles.includes(stage.role));
          const situation = [stage.role, choice.missing, choice.missing === 'role' ? hasRole : levelNeeded(stage.role, task.size)].join(':');
          situations.add(situation);
          tellOwnerOnce(task, situation, `"${task.title}" is ready ${stage.ready}. ${assignReason} ${remedy(choice, stage.role, hasRole)}`);
          continue;
        }
        if (choice.belowLevel) {
          tellOwnerOnce(task, `below:${stage.role}`, `"${task.title}" needs a stronger ${stage.role} than this room has. ${choice.reason} Work like this continues without another notice. To change that, add a stronger ${stage.role} or set an agent's level.`);
        }
        if (choice.agentId !== task.assignedTo) {
          Object.assign(changes, { ...noAssignment, passedOver, assignedTo: choice.agentId, assignReason: choice.reason, assignedAt: now() });
        } else {
          if (passedOver !== task.passedOver) changes.passedOver = passedOver;
          if (excused) changes.assignedAt = now();
        }
      }

      const next = { ...task, ...changes };
      // An agent that holds a task is told once it can claim this one, so the message can't be forgotten by then.
      const tellNow = next.offeredAt === null && next.assignedTo !== null && !holders.has(next.assignedTo);
      if (tellNow) changes.offeredAt = changes.assignedAt = now();
      if (Object.keys(changes).length > 0) change(task, changes);
      if (tellNow && next.assignedTo) {
        messages.send({ roomId, from: 'hub', to: next.assignedTo, text: readyText(task), taskId: task.id });
      }
    }

    for (const { situation } of selectNotices.all(roomId)) {
      const text = String(situation);
      if (!text.startsWith('below:') && !situations.has(text)) deleteNotice.run(roomId, text);
    }
  }

  /**
   * The best agent for a waiting stage, and who has been passed over. `late` means the agent it has didn't claim
   * in time, and `excused` that it keeps the stage and gets more time.
   */
  function choose(
    task: Task, role: Role, agents: Agent[], known: Candidate[], holders: Set<string>, late: boolean,
  ): { choice: Choice; passedOver: string[]; excused: boolean } {
    const { size, changesRequested, assignedTo, passedOver } = task;
    const builder = agents.find((agent) => agent.id === task.builderId) ?? null;
    // An agent working on nothing else may be about to claim this stage.
    const seen = known.map((agent) =>
      agent.id === assignedTo && agent.state === 'busy' && !holders.has(agent.id) ? { ...agent, state: 'free' as const } : agent,
    );
    const pick = (skipped: string[]) => pickAgent({ role, size, builder, changesRequested, passedOver: skipped, assignedTo }, seen);
    let excused = false;
    if (late && assignedTo !== null && !passedOver.includes(assignedTo)) {
      const skipped = [...passedOver, assignedTo];
      const choice = pick(skipped);
      const isFree = (id: string | null) => known.find((agent) => agent.id === id)?.state === 'free';
      // The hub knows that an agent it started is still busy. Moving the stage helps only if the next one is free.
      excused = agents.some(({ id, mode }) => id === assignedTo && mode === 'hub') && !isFree(assignedTo);
      if (!excused || isFree(choice.agentId)) return { choice, passedOver: skipped, excused: false };
    }
    return { choice: pick(passedOver), passedOver, excused };
  }

  function tellOwnerOnce({ roomId, id: taskId }: Task, situation: string, text: string): void {
    if (insertNotice.run(roomId, situation).changes > 0) messages.send({ roomId, from: 'hub', to: 'user', text, taskId });
  }

  /** Adds a finished stage to the shared notes. This never stops the task: problems with the file are handled there. */
  function noteProgress({ roomId, title, id: taskId }: Task, by: string, text: string): void {
    notes.add({ roomId, by, file: 'progress', title, text, taskId });
  }

  /** Only building waits for the tasks this one depends on. Planning can start earlier. */
  function isWaiting(task: Task): boolean {
    return task.status === 'ready' && unfinishedDependencies(task).length > 0;
  }

  function held(agentId: string): Task | undefined {
    const row = selectHeld.get(agentId, now());
    return row && toTask(row);
  }

  function claimable(agentId: string): Task[] {
    const agent = rooms.agent(agentId);
    if (rooms.get(agent.roomId).pausedReason !== null || isLimited(agent) || held(agentId)) return [];
    return selectTasks
      .all(agent.roomId)
      .map(toTask)
      .filter((task) => task.holderId === null && task.assignedTo === agentId && stages[task.status] && !isWaiting(task));
  }

  /** Call inside `db.tx`. The caller has checked the texts. */
  function insert(task: Pick<Task, 'roomId' | 'title' | 'detail' | 'createdBy'> & Partial<Task>): Task {
    const { roomId, title, detail, status = 'open', dependsOn = [], size, partOf, plan, plannerId, createdBy } = task;
    const id = newId();
    const at = now();
    insertTask.run(
      id, roomId, title, detail, status, JSON.stringify(dependsOn), size ?? null, partOf ?? null, plan ?? null, plannerId ?? null,
      createdBy, at, at,
    );
    const added = get(id);
    events.append(roomId, 'task.updated', { task: added });
    return added;
  }

  /** Cancels the parts of an earlier plan that nobody has started. Returns them and the parts that stay. */
  function dropParts(task: Task): { dropped: Task[]; kept: Task[] } {
    const all = selectTasks.all(task.roomId).map(toTask);
    const parts = all.filter((other) => other.partOf === task.id && other.status !== 'cancelled');
    const dropped = parts.filter((part) => part.status === 'ready' && part.holderId === null && part.builderId === null);
    const ids = new Set(dropped.map((part) => part.id));
    for (const part of dropped) change(part, { ...noAssignment, status: 'cancelled', notes: 'A new plan replaced this part.' });
    // Their work is back in the task, so whatever waited for them waits for the task.
    for (const other of all) {
      if (other.id === task.id || ids.has(other.id) || !other.dependsOn.some((id) => ids.has(id))) continue;
      change(other, { dependsOn: [...new Set(other.dependsOn.map((id) => (ids.has(id) ? task.id : id)))] });
    }
    return { dropped, kept: parts.filter((part) => !ids.has(part.id)) };
  }

  return {
    get,
    held,
    claimable,
    list(roomId) {
      rooms.get(roomId);
      return selectTasks.all(roomId).map(toTask);
    },
    create({ roomId, title, detail, dependsOn = [], size, createdBy }) {
      checkTitle(title);
      checkText('Task detail', detail, MAX_TEXT_KB);
      return db.tx(() => {
        if (createdBy !== 'user' && !rooms.agents(roomId).some((agent) => agent.id === createdBy)) {
          throw new HubError('forbidden', 'You can only create tasks in your own room.');
        }
        rooms.get(roomId);
        const dependencies = [...new Set(dependsOn)];
        for (const dependency of dependencies) {
          const { title: wanted, status } = getInRoom(dependency, roomId);
          if (status === 'cancelled') throw new HubError('conflict', `"${wanted}" is cancelled, so no task can wait for it.`);
        }
        const { id } = insert({ roomId, title, detail, dependsOn: dependencies, size, createdBy });
        assignWaiting(roomId);
        return get(id);
      });
    },
    route(roomId) {
      db.tx(() => assignWaiting(roomId));
    },
    assign(taskId, agentId) {
      return db.tx(() => {
        let task = get(taskId);
        const agent = rooms.agent(agentId);
        if (agent.roomId !== task.roomId) throw new HubError('not_found', `There is no agent "${agentId}" in this task's room.`);
        if (hasExpired(task, now())) task = change(task, released(task));
        checkStatus(task, 'assigned', ['open', 'ready', 'review', 'testing']);
        if (task.holderId !== null) {
          throw new HubError('conflict', `"${task.title}" is already claimed by ${rooms.agent(task.holderId).name}.`);
        }
        const role = stages[task.status]!.role;
        if (!agent.roles.includes(role)) {
          throw new HubError('forbidden', `"${task.title}" needs a ${role} now, and ${agent.name} is a ${agent.roles.join(' and ')}.`);
        }
        if (isOwnWork(agent, task)) {
          throw new HubError('forbidden', `${agent.name} built "${task.title}", and nobody checks their own work.`);
        }
        if (agent.status === 'stopped') throw new HubError('conflict', `${agent.name} is stopped. Choose another agent.`);
        change(task, {
          ...noAssignment, assignedTo: agentId, assignReason: 'Assigned by the user.', assignedByOwner: true, assignedAt: now(),
          offeredAt: task.assignedTo === agentId ? task.offeredAt : null,
        });
        assignWaiting(task.roomId);
        return get(taskId);
      });
    },
    restartWaits(taskIds) {
      if (!taskIds) return void updateWaits.run(now());
      for (const id of taskIds) updateWait.run(now(), id);
    },
    askHelper(agentId, question, taskId) {
      checkText('Question', question, MAX_TEXT_KB);
      return db.tx(() => {
        const asker = rooms.agent(agentId);
        const { roomId } = asker;
        const { pausedReason } = rooms.get(roomId);
        if (pausedReason !== null) throw new HubError('conflict', `This room is paused, so nobody can help. Reason: ${pausedReason}`);
        if (taskId !== undefined) getInRoom(taskId, roomId);
        const at = now();
        const open = selectOpenQuestions.all(roomId, at - QUESTION_MS);
        if (open.filter((entry) => entry.asker === agentId).length >= MAX_OPEN_QUESTIONS) {
          throw new HubError('conflict', `${MAX_OPEN_QUESTIONS} of your questions are still unanswered. Wait for an answer, or find out yourself.`);
        }
        // The hub can't wake a session the owner opened, so only one that called lately is asked.
        const agents = rooms.agents(roomId).filter(
          ({ id, mode, lastSeenAt }) =>
            !open.some((entry) => entry.helper === id) && (mode === 'hub' || (lastSeenAt !== null && lastSeenAt + JOINED_AWAKE_MS > at)),
        );
        const helper = pickHelper(agentId, candidates(agents, holdersOf(selectTasks.all(roomId).map(toTask))));
        if (!helper) return null;
        const text = `${question}\n\n(${asker.name} asked this with hub_ask_helper. Look it up without changing any files, then answer with hub_send_message to "${asker.name}". You don't need to claim a task.)`;
        const { id } = messages.send({ roomId, from: agentId, to: helper.id, text, taskId });
        insertQuestion.run(id, agentId, helper.id, at);
        return rooms.agent(helper.id);
      });
    },
    speaker(roomId) {
      const agents = rooms.agents(roomId).filter(({ mode }) => mode === 'hub');
      const known = candidates(agents, holdersOf(selectTasks.all(roomId).map(toTask)));
      const last = selectSpeaker.get(roomId) as { agentId: string } | undefined;
      const pick = (from: Candidate[]) => pickAgent({ role: 'planner', size: null, builder: null, assignedTo: last?.agentId }, from).agentId;
      // Without a planner, anyone can answer a question.
      const id = pick(known) ?? pick(known.map((agent) => ({ ...agent, roles: ['planner'] })));
      return id === null ? null : rooms.agent(id);
    },
    claim(agentId, taskId) {
      return db.tx(() => {
        const agent = rooms.agent(agentId);
        const { pausedReason } = rooms.get(agent.roomId);
        if (pausedReason !== null) {
          throw new HubError('conflict', `This room is paused, so tasks can't be claimed. Reason: ${pausedReason}`);
        }
        const at = now();
        let task = getInRoom(taskId, agent.roomId);
        if (hasExpired(task, at)) {
          change(task, expired(task));
          assignWaiting(agent.roomId);
          task = get(taskId);
        }
        if (task.holderId === agentId) {
          throw new HubError('conflict', `You already hold "${task.title}" with lease ${task.lease}.`);
        }
        if (task.holderId !== null) {
          throw new HubError('conflict', `"${task.title}" is already claimed by ${rooms.agent(task.holderId).name}.`);
        }
        const reason = reasonNotToClaim(agent, task);
        if (reason) throw reason;
        if (isLimited(agent)) {
          throw new HubError('conflict', `Your account has reached its usage limit until ${localTime(agent.limitedUntil!)}, so you can't claim tasks before then. End your turn.`);
        }
        const current = held(agentId);
        if (current) {
          throw new HubError('conflict', `You already hold "${current.title}" (task ${current.id}, lease ${current.lease}). Finish or block it before claiming another.`);
        }
        if (isWaiting(task)) {
          const titles = unfinishedDependencies(task).map((dependency) => `"${dependency.title}"`).join(', ');
          throw new HubError('conflict', `Building "${task.title}" can't start until these tasks are done: ${titles}.`);
        }

        if (task.assignedTo !== agentId) {
          // Something may have changed since the last look, such as a limit that ended.
          assignWaiting(agent.roomId);
          task = get(taskId);
        }
        if (task.assignedTo === null) {
          throw new HubError('conflict', `"${task.title}" can't be claimed now. ${task.assignReason}`);
        }
        if (task.assignedTo !== agentId) {
          const reason = `${rooms.agent(task.assignedTo).name} has "${task.title}", so you can't claim it.`;
          throw new HubError('conflict', `${reason} Reason for the choice: ${task.assignReason} Call hub_get_room to see what you can claim.`);
        }

        const lease = task.lease + 1;
        const claimed = { lease, holderId: agentId, leaseExpiresAt: at + LEASE_MS };
        if (task.status === 'open') change(task, { ...claimed, status: 'planning' });
        else if (task.status === 'ready') change(task, { ...claimed, status: 'in_progress', builderId: agentId });
        else change(task, claimed);
        updateLastTask.run(at, agentId);
        // Stages this agent can't take any more go to others who are free.
        assignWaiting(agent.roomId);
        return { lease };
      });
    },
    release(agentId) {
      db.tx(() => {
        const task = held(agentId);
        if (!task) return;
        change(task, released(task));
        assignWaiting(task.roomId);
      });
    },
    renew(agentId) {
      // No event: this happens on every hub call and changes nothing a person needs to see.
      const at = now();
      extendLeases.run(at + LEASE_MS, agentId, at);
    },
    submitPlan(agentId, taskId, lease, plan, { size, parts = [] } = {}) {
      checkText('Plan', plan, MAX_TEXT_KB);
      if (parts.length > MAX_PARTS) throw new HubError('invalid', `A plan can have up to ${MAX_PARTS} parts. Combine some of them.`);
      const titles = parts.map((part) => titleKey(part.title));
      parts.forEach((part, i) => {
        checkTitle(part.title);
        checkText(`Plan of "${part.title}"`, part.plan, MAX_PART_PLAN_KB);
        if (titles.indexOf(titles[i]!) !== i) throw new HubError('invalid', `Two parts are called "${part.title}". Give each its own title.`);
      });
      return db.tx(() => {
        const task = getHeld(agentId, taskId, lease);
        checkStatus(task, 'given a plan', ['planning']);
        const { roomId, title } = task;
        const { dropped, kept } = dropParts(task);
        const again = kept.find((part) => titles.includes(titleKey(part.title)));
        if (again) {
          throw new HubError('conflict', `"${again.title}" is already a part of this task and is ${label(again.status)}. Leave it out, or give the remaining work another title.`);
        }

        const dependsOn = task.dependsOn.filter((id) => !dropped.some((part) => part.id === id));
        const partIds: string[] = [];
        const before: string[] = [];
        for (const part of parts) {
          const { id } = insert({
            roomId, title: part.title, detail: `Part of "${title}" (task ${taskId}). Do only what the plan of this part says.`,
            status: 'ready', size: part.size, plan: part.plan, plannerId: agentId, partOf: taskId, createdBy: agentId,
            // What the whole task waits for, its first parts wait for too.
            dependsOn: part.when === 'after' ? [taskId] : dependsOn.filter((id) => !kept.some((other) => other.id === id)),
          });
          partIds.push(id);
          if (part.when === 'before') before.push(id);
        }
        // Notes on the last attempt are answered by the new plan.
        const next = change(task, {
          ...noHolder, ...noAssignment, status: 'ready', plan, plannerId: agentId, notes: null, changesRequested: false,
          size: size ?? task.size ?? 'standard', dependsOn: [...dependsOn, ...before],
        });
        notes.add({ roomId, by: agentId, file: 'plan', title, text: plan, taskId });
        parts.forEach((part, i) =>
          notes.add({ roomId, by: agentId, file: 'plan', title: part.title, text: part.plan, taskId: partIds[i] }),
        );
        const names = (list: { title: string }[]) => list.map((part) => `"${part.title}"`).join(', ');
        const split = parts.length > 0 ? ` Split off: ${names(parts)}.` : '';
        const replaced = dropped.length > 0 ? ` Cancelled from the last plan: ${names(dropped)}.` : '';
        noteProgress(next, agentId, `Planned. The plan is in plan.md.${split}${replaced}`);
        assignWaiting(roomId);
        return { ...get(taskId), partIds };
      });
    },
    submit(agentId, taskId, lease, { commit, summary }) {
      if (commit !== null) checkText('Commit', commit);
      checkText('Summary', summary, MAX_TEXT_KB);
      return db.tx(() => {
        const task = getHeld(agentId, taskId, lease);
        checkStatus(task, 'submitted', ['in_progress']);
        const next = change(task, { ...noHolder, ...noAssignment, status: 'review', commit, summary, changesRequested: false });
        noteProgress(next, agentId, `${commit === null ? 'Finished without changing files.' : `Built in commit ${commit}.`}\n\n${summary}`);
        assignWaiting(task.roomId);
        return get(taskId);
      });
    },
    finishCheck(agentId, taskId, lease, verdict, checkNotes) {
      if (verdict === 'changes' || checkNotes.trim()) checkText('Notes', checkNotes, MAX_TEXT_KB);
      return db.tx(() => {
        const task = getHeld(agentId, taskId, lease);
        checkStatus(task, 'reviewed or tested', ['review', 'testing']);

        if (verdict === 'changes') {
          const sendBacks = task.sendBacks + 1;
          // Work that keeps coming back was harder than it looked.
          const size = sendBacks % SEND_BACKS_PER_SIZE === 0 ? largerSize(task.size) : task.size;
          change(task, { ...noHolder, ...noAssignment, status: 'ready', notes: checkNotes, changesRequested: true, sendBacks, size });
          assignWaiting(task.roomId);
          return get(taskId);
        }

        const status = task.status === 'review' ? 'testing' : 'done';
        const next = change(task, { ...noHolder, ...noAssignment, status, notes: checkNotes.trim() ? checkNotes : null });
        const passed = status === 'testing' ? 'Review passed.' : 'Tests passed. The task is done.';
        noteProgress(next, agentId, `${passed}\n\n${checkNotes}`);
        assignWaiting(task.roomId);
        return get(taskId);
      });
    },
    returnToPlanner(agentId, taskId, lease, reason) {
      checkText('Reason', reason, MAX_TEXT_KB);
      return db.tx(() => {
        const task = getHeld(agentId, taskId, lease);
        checkStatus(task, 'returned to the planner', ['in_progress', 'review', 'testing']);
        change(task, { ...noHolder, ...noAssignment, status: 'open', notes: reason, changesRequested: false });
        assignWaiting(task.roomId);
        return get(taskId);
      });
    },
    block(agentId, taskId, lease, reason) {
      checkText('Reason', reason, MAX_TEXT_KB);
      return db.tx(() => {
        const task = getHeld(agentId, taskId, lease);
        checkStatus(task, 'blocked', ['planning', 'in_progress', 'review', 'testing']);
        const next = change(task, { ...noHolder, ...noAssignment, status: 'blocked', blockedReason: reason });
        const text = `${rooms.agent(agentId).name} is blocked on "${task.title}". Reason:\n\n${reason}`;
        messages.send({ roomId: task.roomId, from: 'hub', to: 'user', text, taskId });
        // This agent is free for its next task.
        assignWaiting(task.roomId);
        return next;
      });
    },
    reopen(taskId) {
      return db.tx(() => {
        const task = get(taskId);
        checkStatus(task, 'reopened', ['blocked']);
        change(task, { status: task.plan === null ? 'open' : 'ready', blockedReason: null });
        assignWaiting(task.roomId);
        return get(taskId);
      });
    },
    expire() {
      return db.tx(() => {
        const freed = selectExpired.all(now()).map(toTask);
        for (const task of freed) change(task, expired(task));
        for (const { id } of selectWaitingRooms.all()) assignWaiting(String(id), true);
        return freed.map((task) => task.id);
      });
    },
  };
}

const noHolder = { holderId: null, leaseExpiresAt: null };

const noAssignment = {
  assignedTo: null, assignReason: null, assignedByOwner: false, assignedAt: null, offeredAt: null, passedOver: [] as string[],
};

function toTask(row: Record<string, unknown>): Task {
  return {
    ...row, dependsOn: JSON.parse(String(row.dependsOn)), passedOver: JSON.parse(String(row.passedOver)),
    assignedByOwner: row.assignedByOwner === 1, changesRequested: row.changesRequested === 1,
  } as Task;
}

function hasExpired(task: Task, at: number): boolean {
  return task.leaseExpiresAt !== null && task.leaseExpiresAt <= at;
}

/** What changes when an agent gives up a task it holds. The owner's choice stays, because the stage isn't over. */
function released(task: Task): Partial<Task> {
  const back: Partial<Record<TaskStatus, TaskStatus>> = { planning: 'open', in_progress: 'ready' };
  const assignment = task.assignedByOwner ? { offeredAt: null } : noAssignment;
  return { ...noHolder, ...assignment, status: back[task.status] ?? task.status };
}

/** The same when its lease runs out. It let the task down, so others come first. */
function expired(task: Task): Partial<Task> {
  const passedOver = !task.assignedByOwner && task.holderId !== null ? [task.holderId] : [];
  return { ...released(task), passedOver };
}

/** Whose work a task in this status is. */
export function roleFor(status: TaskStatus): Role {
  return status === 'planning' ? 'planner' : (stages[status]?.role ?? 'builder');
}

/** The statuses in which a task waits to be claimed, and who can claim it. */
const stages: Partial<Record<TaskStatus, { role: Role; ready: string }>> = {
  open: { role: 'planner', ready: 'to plan' },
  ready: { role: 'builder', ready: 'to build' },
  review: { role: 'reviewer', ready: 'for review' },
  testing: { role: 'tester', ready: 'for testing' },
};

/** Tells the agent that was picked. The notes are included when they say what to do. */
function readyText({ id, title, status, plan, notes, changesRequested }: Task): string {
  if (status === 'ready' && changesRequested) {
    return `Changes were requested to "${title}". Claim task ${id} to make them. Notes:\n\n${notes}`;
  }
  if (status === 'open' && plan !== null) {
    return `"${title}" came back because its plan needs work. Claim task ${id} to plan it again. Reason:\n\n${notes}`;
  }
  const where = status === 'ready' ? ' Its plan is on the task.' : '';
  return `"${title}" is ready ${stages[status]?.ready}, and you were chosen for it.${where} Claim task ${id} to start.`;
}

/** What the owner can do when nobody can take a stage. */
function remedy(choice: Choice & { agentId: null }, role: Role, hasRole: boolean): string {
  if (choice.missing === 'role') return hasRole ? `Add another ${role}.` : `Add a ${role}.`;
  if (choice.missing === 'out') return `Resume one of them, or assign another ${role}.`;
  return `${choice.waitUntil === null ? 'The reset time is not reported. ' : ''}You can assign another ${role} instead.`;
}

/** The owner's own sessions may go on; the hub can't tell what they use. */
function isLimited(agent: Agent): boolean {
  return agent.mode === 'hub' && agent.limitedUntil !== null;
}

function isOwnWork(agent: Agent, task: Task): boolean {
  return (task.status === 'review' || task.status === 'testing') && task.builderId === agent.id;
}

function checkTitle(title: string): void {
  checkText('Task title', title);
  if (title.length > MAX_TITLE_LENGTH || /\p{Cc}/u.test(title)) {
    throw new HubError('invalid', `A task title must be one line of up to ${MAX_TITLE_LENGTH} characters.`);
  }
}

const titleKey = (title: string) => title.trim().toLowerCase();

/** Ignores the assignment, holder, dependencies and paused rooms, which `claim` checks itself. */
function reasonNotToClaim(agent: Agent, task: Task): HubError | null {
  const role = stages[task.status]?.role;
  if (!role) return new HubError('conflict', `"${task.title}" can't be claimed because it is ${label(task.status)}.`);
  if (!agent.roles.includes(role)) {
    return new HubError('forbidden', `"${task.title}" needs a ${role} now, and you are a ${agent.roles.join(' and ')}.`);
  }
  if (isOwnWork(agent, task)) {
    return new HubError('forbidden', `You built "${task.title}", so another agent must check it. Nobody checks their own work.`);
  }
  return null;
}

function checkStatus(task: Task, action: string, allowed: TaskStatus[]): void {
  if (allowed.includes(task.status)) return;
  throw new HubError('conflict', `"${task.title}" can't be ${action} because it is ${label(task.status)}.`);
}

function label(status: TaskStatus): string {
  const labels: Record<TaskStatus, string> = {
    open: 'waiting for a plan', planning: 'being planned', ready: 'ready to build', in_progress: 'in progress',
    review: 'in review', testing: 'in testing', done: 'done', blocked: 'blocked', cancelled: 'cancelled',
  };
  return labels[status];
}
