import { HubError, type Agent, type AgentMode, type Platform, type Role, type Room } from '../shared/types.ts';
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
  /** A reason pauses the room; null resumes it. */
  setPaused(roomId: string, reason: string | null): Room;
  addAgent(agent: { roomId: string; name: string; platform: Platform; role: Role; mode: AgentMode }): Agent;
  agent(agentId: string): Agent;
  agents(roomId: string): Agent[];
  /** Ignores letter case. */
  agentByName(roomId: string, name: string): Agent;
};

/** ASCII only, because SQLite's NOCASE ignores case only for ASCII letters. */
const AGENT_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
/** These already mean something as a message's sender or recipient. */
const RESERVED_NAMES = ['all', 'user', 'hub'];
const PLATFORM = /^[a-z0-9-]{1,40}$/;

const ROOM_COLUMNS = `id, name, project_path AS projectPath, goal, paused_reason AS pausedReason, turn_limit AS turnLimit,
  message_limit AS messageLimit, turn_timeout_ms AS turnTimeoutMs, turns_used AS turnsUsed,
  messages_without_progress AS messagesWithoutProgress, created_at AS createdAt`;
const AGENT_COLUMNS = `id, room_id AS roomId, name, platform, role, mode, status, status_reason AS statusReason,
  last_seen_at AS lastSeenAt, created_at AS createdAt`;

export function createRooms({ db, events, now, newId }: Ctx): Rooms {
  const insertRoom = db.sql.prepare(
    'INSERT INTO rooms (id, name, project_path, goal, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  const selectRoom = db.sql.prepare(`SELECT ${ROOM_COLUMNS} FROM rooms WHERE id = ?`);
  const updatePaused = db.sql.prepare('UPDATE rooms SET paused_reason = ? WHERE id = ?');
  const insertAgent = db.sql.prepare(
    'INSERT INTO agents (id, room_id, name, platform, role, mode, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const selectAgent = db.sql.prepare(`SELECT ${AGENT_COLUMNS} FROM agents WHERE id = ?`);
  const selectAgents = db.sql.prepare(`SELECT ${AGENT_COLUMNS} FROM agents WHERE room_id = ? ORDER BY rowid`);
  const selectByName = db.sql.prepare(`SELECT ${AGENT_COLUMNS} FROM agents WHERE room_id = ? AND name = ?`);

  function get(roomId: string): Room {
    const row = selectRoom.get(roomId);
    if (!row) throw new HubError('not_found', `There is no room "${roomId}".`);
    return { ...row } as Room;
  }

  function agent(agentId: string): Agent {
    const row = selectAgent.get(agentId);
    if (!row) throw new HubError('not_found', `There is no agent "${agentId}".`);
    return { ...row } as Agent;
  }

  function agents(roomId: string): Agent[] {
    get(roomId);
    return selectAgents.all(roomId).map((row) => ({ ...row }) as Agent);
  }

  return {
    get,
    agent,
    agents,
    create({ name, projectPath, goal }) {
      checkText('Room name', name);
      checkText('Project folder', projectPath);
      return db.tx(() => {
        const id = newId();
        insertRoom.run(id, name, projectPath, goal, now());
        const room = get(id);
        events.append(id, 'room.updated', { room });
        return room;
      });
    },
    setPaused(roomId, reason) {
      if (reason !== null) checkText('Reason for pausing', reason);
      return db.tx(() => {
        const before = get(roomId);
        if (before.pausedReason === reason) return before;
        updatePaused.run(reason, roomId);
        const room = get(roomId);
        events.append(roomId, 'room.updated', { room });
        return room;
      });
    },
    addAgent({ roomId, name, platform, role, mode }) {
      if (!AGENT_NAME.test(name)) {
        throw new HubError('invalid', 'Agent names use 1 to 32 letters, digits, "-" and "_", and start with a letter or digit.');
      }
      if (RESERVED_NAMES.includes(name.toLowerCase())) {
        throw new HubError('invalid', `"${name}" is reserved. Choose another agent name.`);
      }
      if (!PLATFORM.test(platform)) {
        throw new HubError('invalid', 'A platform id uses 1 to 40 lowercase letters, digits and hyphens, such as "opencode".');
      }
      return db.tx(() => {
        get(roomId);
        if (selectByName.get(roomId, name)) {
          throw new HubError('conflict', `This room already has an agent called "${name}".`);
        }
        const id = newId();
        insertAgent.run(id, roomId, name, platform, role, mode, now());
        const added = agent(id);
        events.append(roomId, 'agent.updated', { agent: added });
        return added;
      });
    },
    agentByName(roomId, name) {
      const row = selectByName.get(roomId, name);
      if (row) return { ...row } as Agent;
      const names = agents(roomId).map((known) => known.name).join(', ');
      throw new HubError('not_found', `There is no agent called "${name}" in this room. Agents here: ${names || 'none'}.`);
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
