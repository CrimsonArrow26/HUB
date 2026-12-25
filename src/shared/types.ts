/** The id of any agent product, such as `opencode`: 1 to 40 lowercase letters, digits and hyphens. */
export type Platform = string;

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

export type Room = {
  id: string;
  name: string;
  projectPath: string;
  goal: string;
  /** Null while the room is running. */
  pausedReason: string | null;
  turnLimit: number;
  messageLimit: number;
  turnTimeoutMs: number;
  turnsUsed: number;
  /** Messages between agents since a task last changed status. */
  messagesWithoutProgress: number;
  createdAt: number;
};

export type Agent = {
  id: string;
  roomId: string;
  name: string;
  platform: Platform;
  role: Role;
  mode: AgentMode;
  status: AgentStatus;
  statusReason: string | null;
  lastSeenAt: number | null;
  createdAt: number;
};

export type Message = {
  /** Rises with every message. */
  id: number;
  roomId: string;
  /** 'user', 'hub' or an agent id. */
  from: string;
  /** 'all', 'user' or an agent id. */
  to: string;
  text: string;
  taskId: string | null;
  createdAt: number;
};

/** Only direct messages wake an agent. */
export type PendingMessage = Message & { direct: boolean };

export type Task = {
  id: string;
  roomId: string;
  title: string;
  detail: string;
  /** Who does the work while the task is `open`. Reviewers and testers take it from there. */
  role: Role;
  status: TaskStatus;
  dependsOn: string[];
  /** Number of the latest claim. It never goes down. */
  lease: number;
  holderId: string | null;
  leaseExpiresAt: number | null;
  /** The last agent to claim the building work. It can't check this task. */
  builderId: string | null;
  commit: string | null;
  summary: string | null;
  /** From the latest review or test. */
  notes: string | null;
  blockedReason: string | null;
  mergedAt: number | null;
  /** 'user' or an agent id. */
  createdBy: string;
  createdAt: number;
  updatedAt: number;
};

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

export type HubErrorCode = 'not_found' | 'forbidden' | 'conflict' | 'invalid' | 'stale_lease';

/** A request the hub refuses, with a message its sender can act on. Any other error is a bug. */
export class HubError extends Error {
  readonly code: HubErrorCode;

  constructor(code: HubErrorCode, message: string) {
    super(message);
    this.name = 'HubError';
    this.code = code;
  }
}
