import type { HubEvent, Message, Note, Task } from '../../shared/types.ts';
import { exactText, safeText } from '../../shared/text.ts';
import type { Run, TurnOutput } from '../../client/api.ts';
import { agentTone, clock, nameOf, runStatus, runTone, shortId, stopwatch, taskTone, taskWords } from '../../client/describe.ts';
import { agentColour, parseRich, say, type Block, type Tone } from '../../client/rich.ts';
import type { RoomState } from '../../client/store.ts';
import { closingText, endedWithMessage, stepCount } from '../../client/turns.ts';

/** One entry of the room's history. Entries are printed once and then belong to the terminal. */
export type FeedItem = { key: string; at: number | null; who: string; text: string; quiet: boolean;
  /** The text with its form. Without it, `text` is shown as it is. */
  blocks?: Block[];
  /** The colour of the agent in `who`. */
  agent?: number | undefined;
  tone?: Tone | undefined;
  /** The owner wrote it, so it stands out. */
  isYours?: boolean;
};

type EndedTurn = { id: string; agentId: string; status: string; startedAt: number; endedAt: number | null };

let own = 0;
/** An answer to a command, which only this window shows. */
export const localItem = (blocks: Block[]): FeedItem => ({ key: `local-${own++}`, at: null, who: '', text: '', quiet: false, blocks });
export const localText = (text: string, tone?: Tone): FeedItem => localItem([say(text, tone && { tone })]);

/** A command as the owner typed it. */
export const typedItem = (text: string): FeedItem => ({ ...localText(text), isYours: true });

export function messageItem(state: RoomState, message: Message): FeedItem | null {
  // What the hub tells one agent is already on screen as a task or a command.
  if (message.from === 'hub' && message.to !== 'user' && message.to !== 'all') return null;
  const to = message.to === 'all' || message.from === 'hub' ? '' : ` to ${nameOf(state, message.to)}`;
  return {
    key: `message-${message.id}`, at: message.createdAt, who: `${nameOf(state, message.from)}${to}`, text: safeText(message.text), quiet: message.from === 'hub',
    agent: agentColour(state.agents, message.from), isYours: message.from === 'user',
    // The hub's own words hold titles and file names, which aren't meant as formatting.
    ...(message.from !== 'hub' && { blocks: parseRich(message.text) }),
  };
}

/** Turns events into entries. It remembers what each task and command was last shown as. */
export function createFeed(state: RoomState) {
  const tasks = new Map(state.tasks.map((task) => [task.id, stageOf(task)]));
  const runs = new Map(state.runs.map((run) => [run.id, run.status]));
  const texts = new Map<string, string>();
  const agents = new Map(state.agents.map(({ id, status }) => [id, status]));
  let paused = state.room.pausedReason;

  return {
    start: (): FeedItem[] => state.messages.slice(-30).flatMap((message) => messageItem(state, message) ?? []),
    add(now: RoomState, { seq, at, type, data }: HubEvent): FeedItem | null {
      const item = (who: string, text: string, quiet = true, from: string | null = null, tone?: Tone): FeedItem => ({
        key: `event-${seq}`, at, who, text: safeText(text), quiet, agent: agentColour(now.agents, from), tone,
      });
      switch (type) {
        case 'message.created':
          return messageItem(now, data.message as Message);
        case 'task.updated': {
          const task = data.task as Task;
          const stage = stageOf(task);
          if (tasks.get(task.id) === stage) return null;
          // The next agent, or why there is none, follows at once.
          if (!task.holderId && !task.assignedTo && !task.assignReason && ['ready', 'review', 'testing'].includes(task.status)) return null;
          tasks.set(task.id, stage);
          const who = task.holderId ?? task.assignedTo;
          const why = task.status === 'blocked' ? task.blockedReason : task.holderId ? null : task.assignReason;
          const by = who ? `, ${task.holderId ? '' : 'for '}${nameOf(now, who)}` : '';
          return item(`Task ${shortId(task.id)}`, `${task.title}: ${taskWords[task.status]}${by}${why ? `. ${why}` : ''}`, true, null, taskTone(task.status));
        }
        case 'run.created':
        case 'run.updated': {
          const run = data.run as Run;
          if (runs.get(run.id) === run.status) return null;
          runs.set(run.id, run.status);
          // The others are counted when the turn ends. A background command goes on after it.
          if (!run.background || run.status === 'awaiting_approval' || run.status === 'denied') return null;
          return { ...item(nameOf(now, run.agentId), '', true, run.agentId, runTone(run)), text: `Command ${shortId(run.id)}, ${runStatus(run)}: ${exactText(run.command)}${run.status === 'running' ? `. /run ${shortId(run.id)} shows it, /end ${shortId(run.id)} stops it` : ''}` };
        }
        case 'turn.updated': return turnItem(now, data.turn as EndedTurn, `event-${seq}`, at);
        case 'agent.updated': {
          const agent = data.agent as RoomState['agents'][number];
          const before = agents.get(agent.id);
          agents.set(agent.id, agent.status);
          if (before === undefined) return item(agent.name, `Joined as ${agent.roles.join(', ')}`, true, agent.id);
          const matters = (status: string | undefined) => status !== undefined && status !== 'idle' && status !== 'working';
          if (before === agent.status || !(matters(before) || matters(agent.status))) return null;
          return item(agent.name, matters(agent.status) ? `${agent.status[0]!.toUpperCase()}${agent.status.slice(1)}${agent.statusReason ? `. ${agent.statusReason}` : ''}` : 'Back', true, agent.id, agentTone(agent.status));
        }
        case 'note.added': {
          const note = data.note as Note | undefined;
          return note && note.file !== 'plan' && note.file !== 'progress' ? item(note.byName, `Added to ${note.file}.md: ${note.title}`, true, note.by) : null;
        }
        case 'room.updated': {
          const { pausedReason } = data.room as RoomState['room'];
          if (pausedReason === paused) return null;
          paused = pausedReason;
          return item('Hub', pausedReason === null ? 'The room is running' : `The room is paused. ${pausedReason}`, false);
        }
        case 'turn.output': {
          const { agentId, kind, text } = data as TurnOutput;
          if (kind !== 'error' || texts.get(agentId) === text) return null;
          texts.set(agentId, text);
          return item(nameOf(now, agentId), `Error: ${text}`, false, agentId, 'bad');
        }
        default:
          return null;
      }
    },
  };
}

/** One entry for a whole turn: how much was done, and the agent's own account of it unless it just wrote that to the owner. */
function turnItem(state: RoomState, { id, agentId, status, startedAt, endedAt }: EndedTurn, key: string, at: number): FeedItem | null {
  if (endedAt === null) return null;
  const name = nameOf(state, agentId);
  const steps = stepCount(state.output, id);
  const commands = state.runs.filter((run) => run.agentId === agentId && run.createdAt >= startedAt);
  const failed = commands.filter((run) => run.status === 'exited' && run.exitCode !== 0).length;
  const hasReported = endedWithMessage(state.output, id) && state.messages.some(({ from, to, createdAt }) => from === agentId && (to === 'user' || to === 'all') && createdAt >= startedAt);
  const account = status === 'ok' && !hasReported ? closingText(state.output, id) : '';
  if (!account && commands.length === 0) return null;
  const count = (many: number, what: string) => `${many} ${what}${many === 1 ? '' : 's'}`;
  const done = [count(steps, 'step'), ...(commands.length ? [`${count(commands.length, 'command')}${failed ? `, ${failed} failed` : ''}`] : [])].join(', ');
  const summary = `Worked ${stopwatch(endedAt - startedAt)}: ${done}. /logs ${name} shows them`;
  return {
    key, at, who: name, text: summary, quiet: !account, agent: agentColour(state.agents, agentId),
    ...(account && { blocks: [...parseRich(account), say(summary, { tone: 'quiet' })] }),
  };
}

const stageOf = (task: Task): string => `${task.status} ${task.holderId ?? task.assignedTo}`;

export const timeOf = ({ at }: FeedItem): string => (at === null ? '' : clock(at));
