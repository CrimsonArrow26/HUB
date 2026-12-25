import { HubError, type Agent, type Role, type Task, type TaskStatus, type Verdict } from '../shared/types.ts';
import { createMessages } from './messages.ts';
import { checkText, createRooms, type Ctx } from './rooms.ts';

export type Tasks = {
  /** `createdBy` is 'user' or an agent id. `role` can only be 'builder', which is the default. */
  create(task: {
    roomId: string;
    title: string;
    detail: string;
    role?: Role;
    dependsOn?: string[];
    createdBy: string;
  }): Task;
  get(taskId: string): Task;
  list(roomId: string): Task[];
  claim(agentId: string, taskId: string): { lease: number };
  /** Extends the agent's leases that haven't run out. */
  renew(agentId: string): void;
  submit(agentId: string, taskId: string, lease: number, work: { commit: string; summary: string }): Task;
  finishCheck(agentId: string, taskId: string, lease: number, verdict: Verdict, notes: string): Task;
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

const TASK_COLUMNS = `id, room_id AS roomId, title, detail, role, status, depends_on AS dependsOn, lease,
  holder_id AS holderId, lease_expires_at AS leaseExpiresAt, builder_id AS builderId, commit_sha AS "commit", summary,
  notes, blocked_reason AS blockedReason, merged_at AS mergedAt, created_by AS createdBy, created_at AS createdAt,
  updated_at AS updatedAt`;

export function createTasks(ctx: Ctx): Tasks {
  const { db, events, now, newId } = ctx;
  const rooms = createRooms(ctx);
  const messages = createMessages(ctx);
  const insertTask = db.sql.prepare(`
    INSERT INTO tasks (id, room_id, title, detail, role, depends_on, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const selectTask = db.sql.prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`);
  const selectTasks = db.sql.prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE room_id = ? ORDER BY rowid`);
  const selectExpired = db.sql.prepare(
    `SELECT ${TASK_COLUMNS} FROM tasks WHERE holder_id IS NOT NULL AND lease_expires_at <= ? ORDER BY rowid`,
  );
  const updateTask = db.sql.prepare(`
    UPDATE tasks SET status = ?, lease = ?, holder_id = ?, lease_expires_at = ?, builder_id = ?, commit_sha = ?,
      summary = ?, notes = ?, blocked_reason = ?, updated_at = ?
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
      next.status, next.lease, next.holderId, next.leaseExpiresAt, next.builderId, next.commit,
      next.summary, next.notes, next.blockedReason, next.updatedAt, next.id,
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
    if (task.status === 'open' && unfinishedDependencies(task).length > 0) return;
    const text = `"${task.title}" is ready ${task.status === 'open' ? 'to build' : `for ${task.status}`}. Claim task ${task.id} to start.`;
    for (const agent of rooms.agents(task.roomId)) {
      if (agent.id !== alreadyTold && !reasonNotToClaim(agent, task)) {
        messages.send({ roomId: task.roomId, from: 'hub', to: agent.id, text, taskId: task.id });
      }
    }
  }

  return {
    get,
    list(roomId) {
      rooms.get(roomId);
      return selectTasks.all(roomId).map(toTask);
    },
    create({ roomId, title, detail, role = 'builder', dependsOn = [], createdBy }) {
      checkText('Task title', title);
      if (title.length > MAX_TITLE_LENGTH || /\p{Cc}/u.test(title)) {
        throw new HubError('invalid', `A task title must be one line of up to ${MAX_TITLE_LENGTH} characters.`);
      }
      checkText('Task detail', detail, MAX_TEXT_KB);
      if (role !== 'builder') {
        throw new HubError('invalid', 'Every task starts with a builder. A reviewer and a tester check it afterwards.');
      }
      return db.tx(() => {
        if (createdBy !== 'user' && !rooms.agents(roomId).some((agent) => agent.id === createdBy)) {
          throw new HubError('forbidden', 'You can only create tasks in your own room.');
        }
        rooms.get(roomId);
        const dependencies = [...new Set(dependsOn)];
        for (const dependency of dependencies) getInRoom(dependency, roomId);

        const id = newId();
        const at = now();
        insertTask.run(id, roomId, title, detail, role, JSON.stringify(dependencies), createdBy, at, at);
        const task = get(id);
        events.append(roomId, 'task.updated', { task });
        tellClaimers(task);
        return task;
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
        const stored = getInRoom(taskId, agent.roomId);
        const task = hasExpired(stored, at) ? { ...stored, ...released(stored) } : stored;
        if (task.holderId === agentId) {
          throw new HubError('conflict', `You already hold "${task.title}" with lease ${task.lease}.`);
        }
        if (task.holderId !== null) {
          throw new HubError('conflict', `"${task.title}" is already claimed by ${rooms.agent(task.holderId).name}.`);
        }
        const reason = reasonNotToClaim(agent, task);
        if (reason) throw reason;
        const unfinished = unfinishedDependencies(task);
        if (unfinished.length > 0) {
          const titles = unfinished.map((dependency) => `"${dependency.title}"`).join(', ');
          throw new HubError('conflict', `"${task.title}" can't start until these tasks are done: ${titles}.`);
        }

        const lease = task.lease + 1;
        const claimed = { lease, holderId: agentId, leaseExpiresAt: at + LEASE_MS };
        change(task, task.status === 'open' ? { ...claimed, status: 'in_progress', builderId: agentId } : claimed);
        return { lease };
      });
    },
    renew(agentId) {
      // No event: this happens on every hub call and changes nothing a person needs to see.
      const at = now();
      extendLeases.run(at + LEASE_MS, agentId, at);
    },
    submit(agentId, taskId, lease, { commit, summary }) {
      checkText('Commit', commit);
      checkText('Summary', summary, MAX_TEXT_KB);
      return db.tx(() => {
        const task = getHeld(agentId, taskId, lease);
        checkStatus(task, 'submitted', ['in_progress']);
        const next = change(task, { ...noHolder, status: 'review', commit, summary });
        tellClaimers(next);
        return next;
      });
    },
    finishCheck(agentId, taskId, lease, verdict, notes) {
      if (verdict === 'changes' || notes.trim()) checkText('Notes', notes, MAX_TEXT_KB);
      return db.tx(() => {
        const task = getHeld(agentId, taskId, lease);
        checkStatus(task, 'reviewed or tested', ['review', 'testing']);

        if (verdict === 'changes') {
          const next = change(task, { ...noHolder, status: 'open', notes });
          const text = `${rooms.agent(agentId).name} asked for changes to "${task.title}". Claim task ${task.id} to make them. Notes:\n\n${notes}`;
          if (task.builderId) messages.send({ roomId: task.roomId, from: 'hub', to: task.builderId, text, taskId });
          tellClaimers(next, task.builderId ?? undefined);
          return next;
        }

        const status = task.status === 'review' ? 'testing' : 'done';
        const next = change(task, { ...noHolder, status, notes: notes.trim() ? notes : null });
        if (status === 'testing') {
          tellClaimers(next);
        } else {
          const waiting = selectTasks.all(task.roomId).map(toTask);
          for (const other of waiting) if (other.status === 'open' && other.dependsOn.includes(taskId)) tellClaimers(other);
        }
        return next;
      });
    },
    block(agentId, taskId, lease, reason) {
      checkText('Reason', reason, MAX_TEXT_KB);
      return db.tx(() => {
        const task = getHeld(agentId, taskId, lease);
        checkStatus(task, 'blocked', ['in_progress', 'review', 'testing']);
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
        const next = change(task, { status: 'open', blockedReason: null });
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
  return { ...noHolder, status: task.status === 'in_progress' ? 'open' : task.status };
}

/** Ignores the current holder, dependencies and paused rooms, which `claim` checks itself. */
function reasonNotToClaim(agent: Agent, task: Task): HubError | null {
  const claimers: Partial<Record<TaskStatus, Role>> = { open: task.role, review: 'reviewer', testing: 'tester' };
  const role = claimers[task.status];
  if (!role) return new HubError('conflict', `"${task.title}" can't be claimed because it is ${label(task.status)}.`);
  if (agent.role !== role) {
    return new HubError('forbidden', `"${task.title}" needs a ${role} now, and you are a ${agent.role}.`);
  }
  if (task.status !== 'open' && task.builderId === agent.id) {
    return new HubError('forbidden', `You built "${task.title}", so another agent must check it. Nobody checks their own work.`);
  }
  return null;
}

function checkStatus(task: Task, action: string, allowed: TaskStatus[]): void {
  if (allowed.includes(task.status)) return;
  throw new HubError('conflict', `"${task.title}" can't be ${action} because it is ${label(task.status)}.`);
}

function label(status: TaskStatus): string {
  return { open: 'open', in_progress: 'in progress', review: 'in review', testing: 'in testing', done: 'done', blocked: 'blocked' }[status];
}
