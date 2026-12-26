import { HubError, type Message, type PendingMessage } from '../shared/types.ts';
import { checkText, createRooms, type Ctx } from './rooms.ts';

export type Messages = {
  /** `from` is 'user', 'hub' or an agent id; `to` is 'all', 'user' or an agent id. */
  /** `wake` names the agents that must answer a message to 'all'. The others only read it with their next work. */
  send(message: { roomId: string; from: string; to: string; text: string; taskId?: string; wake?: string[] }): Message;
  /** Messages the agent hasn't acknowledged, oldest first. */
  pending(agentId: string): PendingMessage[];
  ack(agentId: string, throughId: number): void;
};

const MAX_TEXT_KB = 32;

const MESSAGE_COLUMNS = `id, room_id AS roomId, sender AS "from", recipient AS "to", text, task_id AS taskId,
  created_at AS createdAt`;

export function createMessages(ctx: Ctx): Messages {
  const { db, events, now } = ctx;
  const rooms = createRooms(ctx);
  const insertMessage = db.sql.prepare(
    'INSERT INTO messages (room_id, sender, recipient, text, task_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const selectMessage = db.sql.prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE id = ?`);
  const insertDelivery = db.sql.prepare('INSERT INTO deliveries (agent_id, message_id, wakes) VALUES (?, ?, ?)');
  const selectTask = db.sql.prepare('SELECT 1 FROM tasks WHERE id = ? AND room_id = ?');
  const countMessage = db.sql.prepare(
    'UPDATE rooms SET messages_without_progress = messages_without_progress + 1 WHERE id = ?',
  );
  const selectPending = db.sql.prepare(`
    SELECT ${MESSAGE_COLUMNS}, wakes FROM deliveries JOIN messages ON id = message_id
    WHERE agent_id = ? AND acked_at IS NULL ORDER BY message_id
  `);
  const ackThrough = db.sql.prepare(
    'UPDATE deliveries SET acked_at = ? WHERE agent_id = ? AND message_id <= ? AND acked_at IS NULL',
  );

  return {
    send({ roomId, from, to, text, taskId, wake = [] }) {
      checkText('Message', text, MAX_TEXT_KB);
      return db.tx(() => {
        const agentIds = rooms.agents(roomId).map((agent) => agent.id);
        const fromAgent = agentIds.includes(from);
        if (!fromAgent && from !== 'user' && from !== 'hub') {
          throw new HubError('forbidden', 'You can only send messages in your own room.');
        }
        if (from === to) throw new HubError('invalid', "You can't send a message to yourself.");
        if (to !== 'all' && to !== 'user' && !agentIds.includes(to)) {
          throw new HubError('not_found', `There is no agent "${to}" in this room.`);
        }
        if (taskId !== undefined && !selectTask.get(taskId, roomId)) {
          throw new HubError('not_found', `There is no task "${taskId}" in this room.`);
        }

        const id = Number(insertMessage.run(roomId, from, to, text, taskId ?? null, now()).lastInsertRowid);
        const recipients = rooms.agents(roomId).filter(({ id: agentId, isRemoved }) => agentId === to || (to === 'all' && agentId !== from && !isRemoved)).map((agent) => agent.id);
        for (const agentId of recipients) insertDelivery.run(agentId, id, wake.includes(agentId) ? wake.length : 0);
        if (fromAgent && recipients.length > 0) countMessage.run(roomId);

        const message = { ...selectMessage.get(id) } as Message;
        events.append(roomId, 'message.created', { message });
        return message;
      });
    },
    pending(agentId) {
      rooms.agent(agentId);
      return selectPending.all(agentId).map((row) => {
        const { wakes, ...message } = { ...row } as Message & { wakes: number };
        return { ...message, direct: message.to === agentId || wakes > 0, ...(wakes > 1 && { isShared: true }) };
      });
    },
    ack(agentId, throughId) {
      ackThrough.run(now(), agentId, throughId);
    },
  };
}
