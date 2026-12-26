/** The id of any agent product, such as `opencode`: 1 to 40 lowercase letters, digits and hyphens. */
export type Platform = string;

export const roles = ['planner', 'builder', 'reviewer', 'tester'] as const;
export type Role = (typeof roles)[number];

/** `hub` agents are started by the hub; `joined` ones are sessions the owner opened. */
export const agentModes = ['hub', 'joined'] as const;
export type AgentMode = (typeof agentModes)[number];

/** The model setting that lets the hub pick a model for each task. The agent's level is then the strongest it may use. */
export const AUTO_MODEL = 'auto';

/** How strong an agent's model is, weakest first. It belongs to the model, not the company. */
export const levels = ['light', 'standard', 'strong'] as const;
export type Level = (typeof levels)[number];

/** How much a task asks of an agent. */
export const sizes = ['light', 'standard', 'major'] as const;
export type Size = (typeof sizes)[number];

export type AgentStatus = 'idle' | 'working' | 'paused' | 'failed' | 'stopped' | 'away';

export const taskStatuses = [
  'open', 'planning', 'ready', 'in_progress', 'review', 'testing', 'done', 'blocked', 'cancelled',
] as const;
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
  /** At least one. */
  roles: Role[];
  mode: AgentMode;
  status: AgentStatus;
  statusReason: string | null;
  /** Taken out of the room for good. Only its messages and work still show it, and its name is free. */
  isRemoved: boolean;
  /** Passed to the product as it is. Null means the product's own choice. */
  model: string | null;
  /** `auto` follows the size of the task. Null means the product's own choice. */
  effort: string | null;
  level: Level;
  /** When its account can be used again, or null if no usage limit is reached. Separate from `status`. */
  limitedUntil: number | null;
  lastSeenAt: number | null;
  /** When it last claimed a task. */
  lastTaskAt: number | null;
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

/** `direct` means it was sent to this agent, or to the room with this agent chosen to answer. Only those wake it. */
export type PendingMessage = Message & { direct: boolean; /** Other agents must answer it too. */ isShared?: true };

export type Task = {
  id: string;
  roomId: string;
  title: string;
  detail: string;
  status: TaskStatus;
  dependsOn: string[];
  /** Null until someone suggests one. The planner decides. */
  size: Size | null;
  /** The task whose plan was split to make this one. */
  partOf: string | null;
  /** Who does the current stage. Only this agent can claim it. */
  assignedTo: string | null;
  /** Why this agent, or why nobody. Null while the task isn't waiting for an agent. */
  assignReason: string | null;
  /** The owner chose `assignedTo`, so the hub keeps it until the stage ends. */
  assignedByOwner: boolean;
  /** When its time to claim began. */
  assignedAt: number | null;
  /** When `assignedTo` was told. Null while it holds another task, or this one can't start yet. */
  offeredAt: number | null;
  /** Agents that were given this stage and didn't claim it in time. */
  passedOver: string[];
  /** A review or test sent it back, and it hasn't been submitted again. */
  changesRequested: boolean;
  /** How often a review or test sent it back. */
  sendBacks: number;
  /** Number of the latest claim. It never goes down. */
  lease: number;
  holderId: string | null;
  leaseExpiresAt: number | null;
  plan: string | null;
  /** The agent who wrote the plan. */
  plannerId: string | null;
  /** The last agent to claim the building work. It can't check this task. */
  builderId: string | null;
  commit: string | null;
  summary: string | null;
  /** From the latest review or test, or why the task went back to the planner. */
  notes: string | null;
  blockedReason: string | null;
  mergedAt: number | null;
  /** 'user' or an agent id. */
  createdBy: string;
  createdAt: number;
  updatedAt: number;
};

/** The notes agents can add to. */
export const agentNoteFiles = ['decisions', 'risks', 'questions', 'findings'] as const;
export type AgentNoteFile = (typeof agentNoteFiles)[number];

/** Each is `<name>.md` in the project's `.hub` folder. The hub alone writes the plan and progress. */
export const noteFiles = ['plan', ...agentNoteFiles, 'progress'] as const;
export type NoteFile = (typeof noteFiles)[number];

export type Note = {
  id: string;
  roomId: string;
  file: NoteFile;
  /** The agent's id, then its name and roles when it wrote the note. */
  by: string;
  byName: string;
  byRoles: Role[];
  title: string;
  text: string;
  taskId: string | null;
  createdAt: number;
};

export type UsageLimit = {
  /** The window or model it covers, such as "5 hours". */
  label: string;
  /** 0 to 100. */
  usedPercent: number;
  /** Null if the product doesn't say. */
  resetsAt: number | null;
  /** When the product last reported this figure. */
  reportedAt: number;
};

/** Agents of one platform share its account, so they have the same `limits`. */
export type AgentUsage = {
  agentId: string;
  platform: Platform;
  /** Null means not reported, which says nothing about how much is used. */
  limits: UsageLimit[] | null;
  /** The agent's own session, not the account. Null means not reported. */
  contextUsed: number | null;
  contextSize: number | null;
  cost: string | null;
};

export type TurnStatus = 'running' | 'ok' | 'failed' | 'interrupted';

export type RunStatus = 'awaiting_approval' | 'denied' | 'running' | 'exited' | 'stopped' | 'interrupted';

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'cancelled';

export type Approval = {
  id: string;
  roomId: string;
  agentId: string;
  /** Null if the agent asked to do something with its own tools. */
  runId: string | null;
  taskId: string | null;
  /** The agent's own words. Only set if it didn't say which command it would run; `command` is empty then. */
  title: string | null;
  /** The exact text. Show it with every space and line break. */
  command: string;
  cwd: string;
  /** What reads the text: Windows cmd, or the agent's own shell, which the hub doesn't know. */
  shell: 'cmd' | 'agent';
  /** Why the hub asks. */
  reason: string;
  /** `cancelled` means it ended without a decision. */
  status: ApprovalStatus;
  /** The owner's reason for denying, or why an approved command is waiting or didn't run. */
  note: string | null;
  createdAt: number;
  decidedAt: number | null;
};

/** Changes from one turn to files that can start programs, such as hooks. They are out of the folder until the owner decides. */
export type HookChange = {
  id: string;
  roomId: string;
  agentId: string;
  /** Null if the agent was only answering a message. */
  taskId: string | null;
  /** `text` is the exact change as lines with '+' and '-'. */
  files: { path: string; kind: 'added' | 'changed' | 'deleted'; text: string }[];
  /** Why it can't be kept, or null. */
  problem: string | null;
  /** `keeping` waits for the folder to be free. `failed` was to be kept, but couldn't be. */
  status: 'pending' | 'keeping' | 'kept' | 'discarded' | 'failed';
  note: string | null;
  commit: string | null;
  createdAt: number;
  decidedAt: number | null;
};

export const eventTypes = [
  'room.updated',
  'agent.updated',
  'message.created',
  'task.updated',
  'turn.updated',
  'turn.output',
  'folder_turn.updated',
  'note.added',
  'usage.updated',
  'run.created',
  'run.output',
  'run.updated',
  'approval.updated',
  'hook_change.updated',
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

export type ControlLabel = 'hub_controlled' | 'asks_first' | 'own_permissions';

export type CheckStepId = 'start' | 'hub_tool' | 'memory' | 'shell' | 'edit' | 'outside';

export type CheckStep = {
  id: CheckStepId;
  title: string;
  status: 'passed' | 'failed' | 'not_run';
  reason: string;
  /** Worth showing to the owner, but it doesn't change the label. */
  warning: boolean;
};

export type AgentCheck = {
  definitionId: string;
  /** What this check earned. Whether it still counts is in `AgentControl`. */
  label: ControlLabel;
  /** Why it got this label. */
  reason: string;
  steps: CheckStep[];
  path: string;
  version: string;
  /** Null means the product's own choice. */
  model: string | null;
  checkedAt: number;
  /** The throwaway folder, if Windows would not let the hub delete it. */
  leftBehind: string | null;
};

/** What the hub can say now about one kind of agent on this PC. */
export type AgentControl = {
  definitionId: string;
  label: ControlLabel;
  labelText: string;
  meaning: string;
  reason: string;
  /** The last check, even if it no longer counts. */
  check: AgentCheck | null;
  /** The last check is about this version, program and definition. */
  isCurrent: boolean;
  /** Show it beside every check result. */
  evidenceNote: string;
  needsConfirmation: boolean;
  confirmedAt: number | null;
  /** Names what the owner is looking at. `confirm` takes it back, so a change in between is noticed. */
  seen: string;
};
