import { HubError, type Agent, type Role, type Task, type TaskStatus, type Verdict } from '../shared/types.ts';
import { createMessages } from './messages.ts';
import { createNotes, localTime } from './notes.ts';
import { checkText, createRooms, type Ctx } from './rooms.ts';

export type Tasks = {
  /** `createdBy` is 'user' or an agent id. */
  create(task: {
    roomId: string;
    title: string;
    detail: string;
    dependsOn?: string[];
    createdBy: string;
  }): Task;
  get(taskId: string): Task;
  list(roomId: string): Task[];
  /** Tasks the agent's roles let it claim now, whether or not it holds one or the room is paused. */
  claimable(agentId: string): Task[];
  /** The one task the agent holds with a lease that hasn't run out. */
  held(agentId: string): Task | undefined;
  /** Tells an agent that just joined about the tasks already waiting for someone like it. */
  tellWaiting(agentId: string): void;
  claim(agentId: string, taskId: string): { lease: number };
  /** Frees the task the agent holds, as if its lease had run out. */
  release(agentId: string): void;
  /** Extends the agent's lease if it hasn't run out. */
  renew(agentId: string): void;
  submitPlan(agentId: string, taskId: string, lease: number, plan: string): Task;
  submit(agentId: string, taskId: string, lease: number, work: { commit: string; summary: string }): Task;
  finishCheck(agentId: string, taskId: string, lease: number, verdict: Verdict, notes: string): Task;
  /** The reason goes to the agent who wrote the plan. */
  returnToPlanner(agentId: string, taskId: string, lease: number, reason: string): Task;
  block(agentId: string, taskId: string, lease: number, reason: string): Task;
  /** For the owner only; the caller checks that. */
  reopen(taskId: string): Task;
  /** Frees tasks whose lease has run out and returns their ids. */
  expire(): string[];
};

const LEASE_MS = 10 * 60 * 1000;
const MAX_TITLE_LENGTH = 200;
/** Half the message limit, so notes and reasons always fit in the message that passes them on. */
const MAX_TEXT_KB = 16;

const TASK_COLUMNS = `id, room_id AS roomId, title, detail, status, depends_on AS dependsOn, lease,
  holder_id AS holderId, lease_expires_at AS leaseExpiresAt, plan, planner_id AS plannerId, builder_id AS builderId,
  commit_sha AS "commit", summary, notes, blocked_reason AS blockedReason, merged_at AS mergedAt, created_by AS createdBy,
  created_at AS createdAt, updated_at AS updatedAt`;

export function createTasks(ctx: Ctx): Tasks {
  const { db, events, now, newId } = ctx;
  const rooms = createRooms(ctx);
  const messages = createMessages(ctx);
  const notes = createNotes(ctx);
  const insertTask = db.sql.prepare(`
    INSERT INTO tasks (id, room_id, title, detail, depends_on, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const selectTask = db.sql.prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`);
  const selectTasks = db.sql.prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE room_id = ? ORDER BY rowid`);
  const selectExpired = db.sql.prepare(
    `SELECT ${TASK_COLUMNS} FROM tasks WHERE holder_id IS NOT NULL AND lease_expires_at <= ? ORDER BY rowid`,
  );
  const selectHeld = db.sql.prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE holder_id = ? AND lease_expires_at > ?`);
  const updateTask = db.sql.prepare(`
    UPDATE tasks SET status = ?, lease = ?, holder_id = ?, lease_expires_at = ?, plan = ?, planner_id = ?,
      builder_id = ?, commit_sha = ?, summary = ?, notes = ?, blocked_reason = ?, updated_at = ?
    WHERE id = ?
  `);
  const extendLeases = db.sql.prepare(
    'UPDATE tasks SET lease_expires_at = ? WHERE holder_id = ? AND lease_expires_at > ?',
  );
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
      next.status, next.lease, next.holderId, next.leaseExpiresAt, next.plan, next.plannerId,
      next.builderId, next.commit, next.summary, next.notes, next.blockedReason, next.updatedAt, next.id,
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

  /** A direct message is what wakes an agent. `alreadyTold` has had a message about this change. */
  function tellClaimers(task: Task, alreadyTold?: string): void {
    const stage = stages[task.status];
    if (!stage || isWaiting(task)) return;
    const { roomId, id: taskId, title } = task;
    const agents = rooms.agents(roomId);
    const claimers = agents.filter((agent) => !reasonNotToClaim(agent, task));
    for (const agent of claimers) {
      if (agent.id !== alreadyTold) messages.send({ roomId, from: 'hub', to: agent.id, text: readyText(task), taskId });
    }
    if (claimers.length > 0) return;
    const isOnlyBuilder = agents.some((agent) => agent.roles.includes(stage.role));
    const fix = isOnlyBuilder ? `Add another ${stage.role}, because nobody checks their own work.` : `Add a ${stage.role}.`;
    const text = `"${title}" is ready ${stage.ready}, but no agent in this room can take it. ${fix}`;
    messages.send({ roomId, from: 'hub', to: 'user', text, taskId });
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
    const at = now();
    return selectTasks
      .all(agent.roomId)
      .map((row) => freed(toTask(row), at))
      .filter((task) => task.holderId === null && !reasonNotToClaim(agent, task) && !isWaiting(task));
  }

  return {
    get,
    held,
    claimable,
    list(roomId) {
      rooms.get(roomId);
      return selectTasks.all(roomId).map(toTask);
    },
    create({ roomId, title, detail, dependsOn = [], createdBy }) {
      checkText('Task title', title);
      if (title.length > MAX_TITLE_LENGTH || /\p{Cc}/u.test(title)) {
        throw new HubError('invalid', `A task title must be one line of up to ${MAX_TITLE_LENGTH} characters.`);
      }
      checkText('Task detail', detail, MAX_TEXT_KB);
      return db.tx(() => {
        if (createdBy !== 'user' && !rooms.agents(roomId).some((agent) => agent.id === createdBy)) {
          throw new HubError('forbidden', 'You can only create tasks in your own room.');
        }
        rooms.get(roomId);
        const dependencies = [...new Set(dependsOn)];
        for (const dependency of dependencies) getInRoom(dependency, roomId);

        const id = newId();
        const at = now();
        insertTask.run(id, roomId, title, detail, JSON.stringify(dependencies), createdBy, at, at);
        const task = get(id);
        events.append(roomId, 'task.updated', { task });
        tellClaimers(task);
        return task;
      });
    },
    tellWaiting(agentId) {
      db.tx(() => {
        for (const { id } of claimable(agentId)) {
          const task = get(id);
          // `expire` tells everyone about a task whose lease has run out.
          if (task.holderId !== null) continue;
          messages.send({ roomId: task.roomId, from: 'hub', to: agentId, text: readyText(task), taskId: id });
        }
      });
    },
    claim(agentId, taskId) {
      return db.tx(() => {
        const agent = rooms.agent(agentId);
        const { pausedReason } = rooms.get(agent.roomId);
        if (pausedReason !== null) {
          throw new HubError('conflict', `This room is paused, so tasks can't be claimed. Reason: ${pausedReason}`);
        }
        const at = now();
        const task = freed(getInRoom(taskId, agent.roomId), at);
        if (task.holderId === agentId) {
          throw new HubError('conflict', `You already hold "${task.title}" with lease ${task.lease}.`);
        }
        if (task.holderId !== null) {
          throw new HubError('conflict', `"${task.title}" is already claimed by ${rooms.agent(task.holderId).name}.`);
        }
        const reason = reasonNotToClaim(agent, task);
        if (reason) throw reason;
        if (agent.mode === 'hub' && agent.limitedUntil !== null) {
          throw new HubError('conflict', `Your account has reached its usage limit until ${localTime(agent.limitedUntil)}, so you can't claim tasks before then. End your turn.`);
        }
        const current = held(agentId);
        if (current) {
          throw new HubError('conflict', `You already hold "${current.title}" (task ${current.id}, lease ${current.lease}). Finish or block it before claiming another.`);
        }
        if (isWaiting(task)) {
          const titles = unfinishedDependencies(task).map((dependency) => `"${dependency.title}"`).join(', ');
          throw new HubError('conflict', `Building "${task.title}" can't start until these tasks are done: ${titles}.`);
        }

        const lease = task.lease + 1;
        const claimed = { lease, holderId: agentId, leaseExpiresAt: at + LEASE_MS };
        if (task.status === 'open') change(task, { ...claimed, status: 'planning' });
        else if (task.status === 'ready') change(task, { ...claimed, status: 'in_progress', builderId: agentId });
        else change(task, claimed);
        return { lease };
      });
    },
    release(agentId) {
      db.tx(() => {
        const task = held(agentId);
        if (task) tellClaimers(change(task, released(task)));
      });
    },
    renew(agentId) {
      // No event: this happens on every hub call and changes nothing a person needs to see.
      const at = now();
      extendLeases.run(at + LEASE_MS, agentId, at);
    },
    submitPlan(agentId, taskId, lease, plan) {
      checkText('Plan', plan, MAX_TEXT_KB);
      return db.tx(() => {
        const task = getHeld(agentId, taskId, lease);
        checkStatus(task, 'given a plan', ['planning']);
        // Notes on the last attempt are answered by the new plan.
        const next = change(task, { ...noHolder, status: 'ready', plan, plannerId: agentId, notes: null });
        notes.add({ roomId: next.roomId, by: agentId, file: 'plan', title: next.title, text: plan, taskId });
        noteProgress(next, agentId, 'Planned. The plan is in plan.md.');
        tellClaimers(next);
        return next;
      });
    },
    submit(agentId, taskId, lease, { commit, summary }) {
      checkText('Commit', commit);
      checkText('Summary', summary, MAX_TEXT_KB);
      return db.tx(() => {
        const task = getHeld(agentId, taskId, lease);
        checkStatus(task, 'submitted', ['in_progress']);
        const next = change(task, { ...noHolder, status: 'review', commit, summary });
        noteProgress(next, agentId, `Built in commit ${commit}.\n\n${summary}`);
        tellClaimers(next);
        return next;
      });
    },
    finishCheck(agentId, taskId, lease, verdict, checkNotes) {
      if (verdict === 'changes' || checkNotes.trim()) checkText('Notes', checkNotes, MAX_TEXT_KB);
      return db.tx(() => {
        const task = getHeld(agentId, taskId, lease);
        checkStatus(task, 'reviewed or tested', ['review', 'testing']);

        if (verdict === 'changes') {
          const next = change(task, { ...noHolder, status: 'ready', notes: checkNotes });
          const text = `${rooms.agent(agentId).name} asked for changes to "${task.title}". Claim task ${task.id} to make them. Notes:\n\n${checkNotes}`;
          if (task.builderId) messages.send({ roomId: task.roomId, from: 'hub', to: task.builderId, text, taskId });
          tellClaimers(next, task.builderId ?? undefined);
          return next;
        }

        const status = task.status === 'review' ? 'testing' : 'done';
        const next = change(task, { ...noHolder, status, notes: checkNotes.trim() ? checkNotes : null });
        const passed = status === 'testing' ? 'Review passed.' : 'Tests passed. The task is done.';
        noteProgress(next, agentId, `${passed}\n\n${checkNotes}`);
        if (status === 'testing') {
          tellClaimers(next);
        } else {
          const waiting = selectTasks.all(task.roomId).map(toTask);
          for (const other of waiting) if (other.status === 'ready' && other.dependsOn.includes(taskId)) tellClaimers(other);
        }
        return next;
      });
    },
    returnToPlanner(agentId, taskId, lease, reason) {
      checkText('Reason', reason, MAX_TEXT_KB);
      return db.tx(() => {
        const task = getHeld(agentId, taskId, lease);
        checkStatus(task, 'returned to the planner', ['in_progress', 'review', 'testing']);
        const next = change(task, { ...noHolder, status: 'open', notes: reason });
        const text = `${rooms.agent(agentId).name} returned "${task.title}" because its plan needs work. Claim task ${taskId} to plan it again. Reason:\n\n${reason}`;
        if (task.plannerId) messages.send({ roomId: task.roomId, from: 'hub', to: task.plannerId, text, taskId });
        tellClaimers(next, task.plannerId ?? undefined);
        return next;
      });
    },
    block(agentId, taskId, lease, reason) {
      checkText('Reason', reason, MAX_TEXT_KB);
      return db.tx(() => {
        const task = getHeld(agentId, taskId, lease);
        checkStatus(task, 'blocked', ['planning', 'in_progress', 'review', 'testing']);
        const next = change(task, { ...noHolder, status: 'blocked', blockedReason: reason });
        const text = `${rooms.agent(agentId).name} is blocked on "${task.title}". Reason:\n\n${reason}`;
        messages.send({ roomId: task.roomId, from: 'hub', to: 'user', text, taskId });
        return next;
      });
    },
    reopen(taskId) {
      return db.tx(() => {
        const task = get(taskId);
        checkStatus(task, 'reopened', ['blocked']);
        const next = change(task, { status: task.plan === null ? 'open' : 'ready', blockedReason: null });
        tellClaimers(next);
        return next;
      });
    },
    expire() {
      return db.tx(() =>
        selectExpired.all(now()).map((row) => {
          const task = toTask(row);
          tellClaimers(change(task, released(task)));
          return task.id;
        }),
      );
    },
  };
}

const noHolder = { holderId: null, leaseExpiresAt: null };

function toTask(row: Record<string, unknown>): Task {
  return { ...row, dependsOn: JSON.parse(String(row.dependsOn)) } as Task;
}

function hasExpired(task: Task, at: number): boolean {
  return task.leaseExpiresAt !== null && task.leaseExpiresAt <= at;
}

/** What changes when a lease runs out. */
function released(task: Task): Partial<Task> {
  const back: Partial<Record<TaskStatus, TaskStatus>> = { planning: 'open', in_progress: 'ready' };
  return { ...noHolder, status: back[task.status] ?? task.status };
}

/** The task as others may treat it: a lease that has run out no longer counts, even before `expire` runs. */
function freed(task: Task, at: number): Task {
  return hasExpired(task, at) ? { ...task, ...released(task) } : task;
}

/** The statuses in which a task waits to be claimed, and who can claim it. */
const stages: Partial<Record<TaskStatus, { role: Role; ready: string }>> = {
  open: { role: 'planner', ready: 'to plan' },
  ready: { role: 'builder', ready: 'to build' },
  review: { role: 'reviewer', ready: 'for review' },
  testing: { role: 'tester', ready: 'for testing' },
};

function readyText(task: Task): string {
  const plan = task.status === 'ready' ? ' Its plan is on the task.' : '';
  return `"${task.title}" is ready ${stages[task.status]?.ready}.${plan} Claim task ${task.id} to start.`;
}

/** Ignores the current holder, dependencies and paused rooms, which `claim` checks itself. */
function reasonNotToClaim(agent: Agent, task: Task): HubError | null {
  const role = stages[task.status]?.role;
  if (!role) return new HubError('conflict', `"${task.title}" can't be claimed because it is ${label(task.status)}.`);
  if (!agent.roles.includes(role)) {
    return new HubError('forbidden', `"${task.title}" needs a ${role} now, and you are a ${agent.roles.join(' and ')}.`);
  }
  if ((task.status === 'review' || task.status === 'testing') && task.builderId === agent.id) {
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
    review: 'in review', testing: 'in testing', done: 'done', blocked: 'blocked',
  };
  return labels[status];
}
