import { safeText } from '../shared/text.ts';
import type { Agent, AgentUsage, Task, UsageLimit } from '../shared/types.ts';
import type { FolderState, Run } from './api.ts';
import type { Tone } from './rich.ts';
import type { RoomState } from './store.ts';

/** The words both interfaces use for the same things. */

export const statusWords: Record<Agent['status'], string> = {
  idle: 'Idle', working: 'Working', paused: 'Paused', failed: 'Failed', stopped: 'Stopped', away: 'Away',
};
export const taskWords: Record<Task['status'], string> = {
  open: 'Needs a plan', planning: 'Planning', ready: 'Ready to build', in_progress: 'Building', review: 'In review', testing: 'Testing',
  done: 'Done', blocked: 'Blocked', cancelled: 'Cancelled',
};
/** The columns of the task board. */
export const stages: { title: string; statuses: Task['status'][] }[] = [
  { title: 'Plan', statuses: ['open', 'planning'] },
  { title: 'Build', statuses: ['ready', 'in_progress'] },
  { title: 'Review', statuses: ['review'] },
  { title: 'Test', statuses: ['testing'] },
  { title: 'Blocked', statuses: ['blocked'] },
  { title: 'Done', statuses: ['done', 'cancelled'] },
];
export const runWords: Record<Run['status'], string> = {
  awaiting_approval: 'Waiting for approval', denied: 'Denied', running: 'Running', exited: 'Exited', stopped: 'Stopped', interrupted: 'Interrupted',
};

export const taskTone = (status: Task['status']): Tone | undefined =>
  status === 'done' ? 'good' : status === 'blocked' ? 'bad' : ['planning', 'in_progress', 'review', 'testing'].includes(status) ? 'accent' : undefined;
export const agentTone = (status: Agent['status']): Tone | undefined =>
  status === 'working' ? 'accent' : status === 'failed' ? 'bad' : status === 'paused' || status === 'away' ? 'wait' : undefined;
export const limitTone = (percent: number): Tone => (percent >= 100 ? 'bad' : percent >= 80 ? 'wait' : 'accent');
export const runTone = ({ status, exitCode }: Run): Tone | undefined =>
  status === 'running' ? 'accent' : status === 'awaiting_approval' ? 'wait' : status === 'exited' ? (exitCode === 0 ? 'good' : 'bad') : undefined;

export function runStatus({ status, exitCode }: Run): string {
  return status === 'exited' && exitCode !== null ? `Exited with code ${exitCode}` : runWords[status];
}

/** The agents of the room, without those the owner removed. */
export const present = ({ agents }: Pick<RoomState, 'agents'>): Agent[] => agents.filter(({ isRemoved }) => !isRemoved);

export function nameOf(state: Pick<RoomState, 'agents'>, id: string | null): string {
  if (id === null) return 'Nobody';
  if (id === 'user') return 'You';
  if (id === 'hub') return 'Hub';
  if (id === 'all') return 'everyone';
  return state.agents.find((agent) => agent.id === id)?.name ?? 'An agent';
}

export const clock = (at: number): string =>
  new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

/** Such as "5 min". */
export function duration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

export function limitText({ label, usedPercent, resetsAt, reportedAt }: UsageLimit, now: number): string {
  const reset = resetsAt === null ? '' : resetsAt > now ? `, resets in ${duration(resetsAt - now)}` : ', reset due';
  return `${label}: ${Math.round(usedPercent)}% used${reset} (reported ${duration(now - reportedAt)} ago)`;
}

export function usageLines(usage: AgentUsage | undefined, now: number): string[] {
  const lines = usage?.limits?.length ? usage.limits.map((limit) => limitText(limit, now)) : ['Limits: Not reported'];
  if (usage?.contextUsed != null) {
    lines.push(`Session: ${usage.contextUsed.toLocaleString()} tokens${usage.contextSize ? ` of ${usage.contextSize.toLocaleString()}` : ''}`);
  }
  if (usage?.cost) lines.push(`Cost: ${usage.cost}`);
  return lines;
}

/** The fullest limit, for one short line. Null if none is reported. */
export function fullest(usage: AgentUsage | undefined): UsageLimit | null {
  return usage?.limits?.reduce((most, limit) => (limit.usedPercent > most.usedPercent ? limit : most), usage.limits[0]!) ?? null;
}

export function folderText(state: Pick<RoomState, 'agents'>, folder: FolderState): string {
  if (!folder.isOpen) return 'Not started';
  const waiting = folder.waiting.map(({ agentId }) => nameOf(state, agentId)).join(', ');
  return `Folder: ${folder.holder ? nameOf(state, folder.holder.agentId) : 'free'}${waiting ? ` (waiting: ${waiting})` : ''}`;
}

/** Enough of an id to type. */
/** What a working agent is doing, or null if it isn't working. */
export function currentStep({ output, workingSince }: Pick<RoomState, 'output' | 'workingSince'>, agentId: string): string | null {
  const since = workingSince[agentId];
  if (since === undefined) return null;
  const last = output.findLast((piece) => piece.agentId === agentId && piece.at >= since);
  return !last ? 'Starting' : last.kind === 'text' ? 'Writing' : safeText(last.text).split('\n')[0]!;
}

/** Minutes and seconds, for something that goes on right now. */
export function stopwatch(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export const shortId = (id: string): string => id.slice(0, 6);

/** Hook changes the owner hasn't decided. */
export const undecided = ({ hookChanges }: Pick<RoomState, 'hookChanges'>) => hookChanges.filter(({ status }) => status === 'pending');

/** How many requests wait for the owner. */
export const waitingCount = (state: Pick<RoomState, 'approvals' | 'hookChanges'>): number => state.approvals.length + undecided(state).length;

export const isOpenTask = ({ status }: Task): boolean => status !== 'done' && status !== 'cancelled';
