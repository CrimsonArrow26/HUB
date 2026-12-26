import { HubError, roles as knownRoles, type Agent, type AgentMode, type Platform, type Role, type Room } from '../shared/types.ts';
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

export type Rooms = {
  create(room: { name: string; projectPath: string; goal: string }): Room;
  get(roomId: string): Room;
  /** Oldest first. */
  list(): Room[];
  /** Restarts the turn and no-progress counts, because the limits are per goal. */
  setGoal(roomId: string, goal: string): Room;
  /** A reason pauses the room; null resumes it and restarts the turn and no-progress counts. */
  setPaused(roomId: string, reason: string | null): Room;
  addAgent(agent: { roomId: string; name: string; platform: Platform; roles: Role[]; mode: AgentMode }): Agent;
  agent(agentId: string): Agent;
  agents(roomId: string): Agent[];
  /** Ignores letter case. */
  agentByName(roomId: string, name: string): Agent;
  /** Records that the agent just called the hub. */
  seen(agentId: string): void;
};

/** ASCII only, because SQLite's NOCASE ignores case only for ASCII letters. */
const AGENT_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
/** These already mean something as a message's sender or recipient. */
const RESERVED_NAMES = ['all', 'user', 'hub'];
const PLATFORM = /^[a-z0-9-]{1,40}$/;
const MAX_GOAL_KB = 16;

const ROOM_COLUMNS = `id, name, project_path AS projectPath, goal, paused_reason AS pausedReason, turn_limit AS turnLimit,
  message_limit AS messageLimit, turn_timeout_ms AS turnTimeoutMs, turns_used AS turnsUsed,
  messages_without_progress AS messagesWithoutProgress, created_at AS createdAt`;
const AGENT_COLUMNS = `id, room_id AS roomId, name, platform, roles, mode, status, status_reason AS statusReason,
  (SELECT max(limited_until) FROM usage WHERE usage.platform = agents.platform) AS limitedUntil,
  last_seen_at AS lastSeenAt, created_at AS createdAt`;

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
    'INSERT INTO agents (id, room_id, name, platform, roles, mode, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const selectAgent = db.sql.prepare(`SELECT ${AGENT_COLUMNS} FROM agents WHERE id = ?`);
  const selectAgents = db.sql.prepare(`SELECT ${AGENT_COLUMNS} FROM agents WHERE room_id = ? ORDER BY rowid`);
  const selectByName = db.sql.prepare(`SELECT ${AGENT_COLUMNS} FROM agents WHERE room_id = ? AND name = ?`);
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
    return { ...row, limitedUntil, roles: JSON.parse(String(row.roles)) } as Agent;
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
        if (reason === null) resetCounts.run(roomId);
        const room = get(roomId);
        events.append(roomId, 'room.updated', { room });
        return room;
      });
    },
    addAgent({ roomId, name, platform, roles, mode }) {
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
      return db.tx(() => {
        get(roomId);
        if (selectByName.get(roomId, name)) {
          throw new HubError('conflict', `This room already has an agent called "${name}".`);
        }
        const id = newId();
        insertAgent.run(id, roomId, name, platform, JSON.stringify([...new Set(roles)]), mode, now());
        const added = agent(id);
        events.append(roomId, 'agent.updated', { agent: added });
        return added;
      });
    },
    agentByName(roomId, name) {
      const row = selectByName.get(roomId, name);
      if (row) return toAgent(row);
      const names = agents(roomId).map((known) => known.name).join(', ');
      throw new HubError('not_found', `There is no agent called "${name}" in this room. Agents here: ${names || 'none'}.`);
    },
    seen(agentId) {
      // No event: this happens on every call an agent makes.
      updateSeen.run(now(), agentId);
    },
  };
}

/** Refuses blank text, and text over `maxKb` measured in UTF-8. */
export function checkText(what: string, text: string, maxKb = Infinity): void {
  if (!text.trim()) throw new HubError('invalid', `${what} is empty.`);
  if (Buffer.byteLength(text) > maxKb * 1024) {
    throw new HubError('invalid', `${what} is over the ${maxKb} KB limit. Shorten it, or put the details in a file.`);
  }
}
