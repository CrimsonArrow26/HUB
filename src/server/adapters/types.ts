export interface AgentAdapter {
  detect(): Promise<{ path: string; version: string } | null>;
  runTurn(turn: TurnInput): Promise<TurnResult>;
  /** Ends anything kept running between turns for this agent. */
  release(agentId: string): Promise<void>;
  /** Account limits, for products that can be asked without a model turn. */
  usage?(): Promise<Usage | null>;
}

export type TurnInput = {
  agentId: string;
  sessionId?: string;
  /** The room's project folder, shared by all its agents. */
  cwd: string;
  /** 'read' unless the agent holds the turn. */
  access: 'read' | 'write';
  /** The product's own model name. Without it, the product's default is used. */
  model?: string;
  /** The product's own reasoning setting, such as `high`. */
  effort?: string;
  prompt: string;
  hubUrl: string;
  token: string;
  signal: AbortSignal;
  onEvent(event: TurnEvent): void;
  onPermission(request: PermissionRequest): Promise<PermissionDecision>;
};

export type TurnEvent = { type: 'text' | 'tool' | 'error'; text: string } | { type: 'usage'; usage: Usage };

export type Usage = {
  limits: { label: string; usedPercent: number; resetsAt: number | null }[];
  contextUsed?: number;
  contextSize?: number;
  cost?: string;
};

/** `kind` is the agent's own word for it, such as `edit`, `read` or `execute`. */
export type PermissionRequest = { title: string; kind?: string; command?: string; paths?: string[] };

export type PermissionDecision = 'allow_once' | 'reject';

export type TurnFailureKind = 'signed_out' | 'quota' | 'session_lost' | 'other';

export type TurnResult =
  | { ok: true; sessionId?: string }
  | { ok: false; sessionId?: string; error: string; kind: TurnFailureKind };
