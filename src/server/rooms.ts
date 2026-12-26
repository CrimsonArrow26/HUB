import {
  HubError, roles as knownRoles, type Agent, type AgentMode, type AgentStatus, type Level, type Platform, type Role, type Room,
} from '../shared/types.ts';
import type { Db } from './db.ts';
import type { Events } from './events.ts';

/** What every hub module is built from. */
export type Ctx = {
  db: Db;
  events: Events;
  /** Milliseconds since the Unix epoch. */
  now: () => number;
  newId: () => string;
};

export type ModelSettings = { model?: string | null; effort?: string | null; level?: Level };

export type Rooms = {
  create(room: { name: string; projectPath: string; goal: string }): Room;
  get(roomId: string): Room;
  /** Oldest first. */
  list(): Room[];
  /** Restarts the turn and no-progress counts, because the limits are per goal. */
  setGoal(roomId: string, goal: string): Room;
  /** A reason pauses the room; null resumes it and restarts the turn and no-progress counts and the time agents have to claim. */
  setPaused(roomId: string, reason: string | null): Room;
  /** The level is `standard` unless given. Call `tasks.route` afterwards, in the same transaction. */
  addAgent(agent: { roomId: string; name: string; platform: Platform; roles: Role[]; mode: AgentMode } & ModelSettings): Agent;
  /** Changes only what is given; null leaves the choice to the product. Call `tasks.route` afterwards, in the same transaction. */
  updateAgent(agentId: string, changes: ModelSettings): Agent;
  /** Call `tasks.route` afterwards, in the same transaction, unless the change is only between idle and working. */
  setAgentStatus(agentId: string, status: AgentStatus, reason?: string | null): Agent;
  /** Frees the name of a stopped agent. What it wrote and did stays. */
  removeAgent(agentId: string): Agent;
  agent(agentId: string): Agent;
  /** Removed ones too, to put names to what they did. */
  agents(roomId: string): Agent[];
  /** Ignores letter case. */
  agentByName(roomId: string, name: string): Agent;
  /** Records that the agent just called the hub. True if it was away: call `tasks.route` afterwards, in the same transaction. */
  seen(agentId: string): boolean;
  /** Marks joined agents that have been silent too long. Returns their rooms: call `tasks.route` for each, in the same transaction. */
  markAway(): string[];
};

/** ASCII only, because SQLite's NOCASE ignores case only for ASCII letters. */
const AGENT_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
/** These already mean something as a message's sender or recipient. */
const RESERVED_NAMES = ['all', 'user', 'hub'];
const PLATFORM = /^[a-z0-9-]{1,40}$/;
const MAX_GOAL_KB = 16;
/** A joined agent counts as away after this long without a call, because the hub can't wake it. */
export const JOINED_AWAKE_MS = 2 * 60 * 1000;
export const AWAY = 'Waiting for you to prompt it';
/** Not starting with a hyphen, which a program would read as an option. */
const MODEL = /^[^\s\p{Cc}-][^\p{Cc}]{0,199}$/u;
const EFFORT = /^[a-z0-9][a-z0-9_-]{0,39}$/i;

const ROOM_COLUMNS = `id, name, project_path AS projectPath, goal, paused_reason AS pausedReason, turn_limit AS turnLimit,
  message_limit AS messageLimit, turn_timeout_ms AS turnTimeoutMs, turns_used AS turnsUsed,
  messages_without_progress AS messagesWithoutProgress, created_at AS createdAt`;
const AGENT_COLUMNS = `id, room_id AS roomId, coalesce(removed_as, name) AS name, removed_as IS NOT NULL AS isRemoved, platform, roles, mode, status, status_reason AS statusReason,
  model, effort, level,
  (SELECT max(limited_until) FROM usage WHERE usage.platform = agents.platform) AS limitedUntil,
  last_seen_at AS lastSeenAt, last_task_at AS lastTaskAt, created_at AS createdAt`;

export function createRooms({ db, events, now, newId }: Ctx): Rooms {
  const insertRoom = db.sql.prepare(
    'INSERT INTO rooms (id, name, project_path, goal, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  const selectRoom = db.sql.prepare(`SELECT ${ROOM_COLUMNS} FROM rooms WHERE id = ?`);
  const selectRooms = db.sql.prepare(`SELECT ${ROOM_COLUMNS} FROM rooms ORDER BY rowid`);
  const updateGoal = db.sql.prepare('UPDATE rooms SET goal = ? WHERE id = ?');
  const updatePaused = db.sql.prepare('UPDATE rooms SET paused_reason = ? WHERE id = ?');
  const resetCounts = db.sql.prepare('UPDATE rooms SET turns_used = 0, messages_without_progress = 0 WHERE id = ?');
  const insertAgent = db.sql.prepare(
    'INSERT INTO agents (id, room_id, name, platform, roles, mode, model, effort, level, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const updateModel = db.sql.prepare('UPDATE agents SET model = ?, effort = ?, level = ? WHERE id = ?');
  const markRemoved = db.sql.prepare("UPDATE agents SET removed_as = name, name = '~' || id WHERE id = ?");
  const updateStatus = db.sql.prepare('UPDATE agents SET status = ?, status_reason = ? WHERE id = ?');
  const restartWaits = db.sql.prepare('UPDATE tasks SET assigned_at = ? WHERE room_id = ? AND holder_id IS NULL AND assigned_at IS NOT NULL');
  const selectAgent = db.sql.prepare(`SELECT ${AGENT_COLUMNS} FROM agents WHERE id = ?`);
  const selectAgents = db.sql.prepare(`SELECT ${AGENT_COLUMNS} FROM agents WHERE room_id = ? ORDER BY rowid`);
  const selectByName = db.sql.prepare(`SELECT ${AGENT_COLUMNS} FROM agents WHERE room_id = ? AND name = ?`);
  const selectSilent = db.sql.prepare(
    "SELECT id FROM agents WHERE mode = 'joined' AND status IN ('idle', 'working') AND coalesce(last_seen_at, 0) <= ? ORDER BY rowid",
  );
  const updateSeen = db.sql.prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?');

  function get(roomId: string): Room {
    const row = selectRoom.get(roomId);
    if (!row) throw new HubError('not_found', `There is no room "${roomId}".`);
    return { ...row } as Room;
  }

  function agent(agentId: string): Agent {
    const row = selectAgent.get(agentId);
    if (!row) throw new HubError('not_found', `There is no agent "${agentId}".`);
    return toAgent(row);
  }

  function agents(roomId: string): Agent[] {
    get(roomId);
    return selectAgents.all(roomId).map(toAgent);
  }

  function toAgent(row: Record<string, unknown>): Agent {
    const limitedUntil = row.limitedUntil !== null && Number(row.limitedUntil) > now() ? Number(row.limitedUntil) : null;
    return { ...row, isRemoved: row.isRemoved === 1, limitedUntil, roles: JSON.parse(String(row.roles)) } as Agent;
  }

  function announced(agentId: string): Agent {
    const changed = agent(agentId);
    events.append(changed.roomId, 'agent.updated', { agent: changed });
    return changed;
  }

  return {
    get,
    agent,
    agents,
    list: () => selectRooms.all().map((row) => ({ ...row }) as Room),
    create({ name, projectPath, goal }) {
      checkText('Room name', name);
      checkText('Project folder', projectPath);
      if (goal) checkText('Goal', goal, MAX_GOAL_KB);
      return db.tx(() => {
        const id = newId();
        insertRoom.run(id, name, projectPath, goal, now());
        const room = get(id);
        events.append(id, 'room.updated', { room });
        return room;
      });
    },
    setGoal(roomId, goal) {
      checkText('Goal', goal, MAX_GOAL_KB);
      return db.tx(() => {
        const before = get(roomId);
        if (before.goal === goal) return before;
        updateGoal.run(goal, roomId);
        resetCounts.run(roomId);
        const room = get(roomId);
        events.append(roomId, 'room.updated', { room });
        return room;
      });
    },
    setPaused(roomId, reason) {
      if (reason !== null) checkText('Reason for pausing', reason);
      return db.tx(() => {
        const before = get(roomId);
        if (before.pausedReason === reason) return before;
        updatePaused.run(reason, roomId);
        if (reason === null) {
          resetCounts.run(roomId);
          // Nobody could claim during the pause, so it doesn't count.
          restartWaits.run(now(), roomId);
        }
        const room = get(roomId);
        events.append(roomId, 'room.updated', { room });
        return room;
      });
    },
    addAgent({ roomId, name, platform, roles, mode, model = null, effort = null, level = 'standard' }) {
      if (!AGENT_NAME.test(name)) {
        throw new HubError('invalid', 'Agent names use 1 to 32 letters, digits, "-" and "_", and start with a letter or digit.');
      }
      if (RESERVED_NAMES.includes(name.toLowerCase())) {
        throw new HubError('invalid', `"${name}" is reserved. Choose another agent name.`);
      }
      if (!PLATFORM.test(platform)) {
        throw new HubError('invalid', 'A platform id uses 1 to 40 lowercase letters, digits and hyphens, such as "opencode".');
      }
      if (roles.length === 0 || !roles.every((role) => knownRoles.includes(role))) {
        throw new HubError('invalid', `An agent needs at least one of these roles: ${knownRoles.join(', ')}.`);
      }
      checkModel(model, effort);
      return db.tx(() => {
        get(roomId);
        if (selectByName.get(roomId, name)) {
          throw new HubError('conflict', `This room already has an agent called "${name}".`);
        }
        const id = newId();
        insertAgent.run(id, roomId, name, platform, JSON.stringify([...new Set(roles)]), mode, model, effort, level, now());
        const added = agent(id);
        events.append(roomId, 'agent.updated', { agent: added });
        return added;
      });
    },
    updateAgent(agentId, changes) {
      return db.tx(() => {
        const before = agent(agentId);
        const { model = before.model, effort = before.effort, level = before.level } = changes;
        checkModel(model, effort);
        if (model === before.model && effort === before.effort && level === before.level) return before;
        updateModel.run(model, effort, level, agentId);
        return announced(agentId);
      });
    },
    setAgentStatus(agentId, status, reason = null) {
      return db.tx(() => {
        const before = agent(agentId);
        if (status === before.status && reason === before.statusReason) return before;
        updateStatus.run(status, reason, agentId);
        return announced(agentId);
      });
    },
    removeAgent(agentId) {
      return db.tx(() => {
        const { name, status, isRemoved } = agent(agentId);
        if (isRemoved) return agent(agentId);
        if (status !== 'stopped') throw new HubError('conflict', `Stop ${name} before you remove it.`);
        markRemoved.run(agentId);
        return announced(agentId);
      });
    },
    agentByName(roomId, name) {
      const row = selectByName.get(roomId, name);
      if (row) return toAgent(row);
      const names = agents(roomId).filter(({ isRemoved }) => !isRemoved).map((known) => known.name).join(', ');
      throw new HubError('not_found', `There is no agent called "${name}" in this room. Agents here: ${names || 'none'}.`);
    },
    seen(agentId) {
      // No event: this happens on every call an agent makes.
      updateSeen.run(now(), agentId);
      if (agent(agentId).status !== 'away') return false;
      updateStatus.run('idle', null, agentId);
      announced(agentId);
      return true;
    },
    markAway() {
      return db.tx(() => {
        const silent = selectSilent.all(now() - JOINED_AWAKE_MS).map((row) => {
          updateStatus.run('away', AWAY, String(row.id));
          return announced(String(row.id)).roomId;
        });
        return [...new Set(silent)];
      });
    },
  };
}

function checkModel(model: string | null, effort: string | null): void {
  if (model !== null && !MODEL.test(model)) {
    throw new HubError('invalid', 'A model name is one line of up to 200 characters and does not start with a space or "-".');
  }
  if (effort !== null && !EFFORT.test(effort)) {
    throw new HubError('invalid', 'An effort is one word, such as "high", or "auto" to follow the size of the task.');
  }
}

/** Refuses blank text, and text over `maxKb` measured in UTF-8. */
export function checkText(what: string, text: string, maxKb = Infinity): void {
  if (!text.trim()) throw new HubError('invalid', `${what} is empty.`);
  if (Buffer.byteLength(text) > maxKb * 1024) {
    throw new HubError('invalid', `${what} is over the ${maxKb} KB limit. Shorten it, or put the details in a file.`);
  }
}
