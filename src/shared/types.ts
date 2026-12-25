export const platforms = ['claude', 'codex', 'antigravity', 'fake'] as const;
export type Platform = (typeof platforms)[number];

export const roles = ['builder', 'reviewer', 'tester'] as const;
export type Role = (typeof roles)[number];

/** `hub` agents are started by the hub; `joined` ones are sessions the owner opened. */
export const agentModes = ['hub', 'joined'] as const;
export type AgentMode = (typeof agentModes)[number];

export type AgentStatus = 'idle' | 'working' | 'paused' | 'failed' | 'stopped' | 'away';

export const taskStatuses = ['open', 'in_progress', 'review', 'testing', 'done', 'blocked'] as const;
export type TaskStatus = (typeof taskStatuses)[number];

export const verdicts = ['pass', 'changes'] as const;
export type Verdict = (typeof verdicts)[number];

export type TurnStatus = 'running' | 'ok' | 'failed' | 'interrupted';

export type RunStatus = 'awaiting_approval' | 'denied' | 'running' | 'exited' | 'stopped' | 'interrupted';

export type ApprovalStatus = 'pending' | 'approved' | 'denied';

export const eventTypes = [
  'room.updated',
  'agent.updated',
  'message.created',
  'task.updated',
  'turn.updated',
  'run.created',
  'run.output',
  'run.updated',
  'approval.updated',
] as const;
export type EventType = (typeof eventTypes)[number];

export type EventData = Record<string, unknown>;

export type HubEvent = {
  seq: number;
  roomId: string;
  type: EventType;
  /** Milliseconds since the Unix epoch. */
  at: number;
  data: EventData;
};

export type TurnEvent = { type: 'text' | 'tool' | 'error'; text: string };

export type TurnResult = { sessionId: string; ok: boolean; error?: string };

export type TurnRequest = {
  sessionId?: string;
  cwd: string;
  prompt: string;
  hubUrl: string;
  token: string;
  signal: AbortSignal;
  onEvent(event: TurnEvent): void;
};

export interface AgentAdapter {
  platform: Platform;
  detect(): Promise<{ path: string; version: string } | null>;
  runTurn(turn: TurnRequest): Promise<TurnResult>;
  joinCommand(target: { hubUrl: string; tokenFile: string }): string;
}
