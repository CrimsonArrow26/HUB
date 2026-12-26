import type {
  Agent, AgentControl, AgentUsage, Approval, HookChange, HubErrorCode, Level, Message, Note, NoteFile, Role, Room, Size, Task,
} from '../shared/types.ts';

/** For both interfaces, so nothing here may need Node or a browser. */

export type Run = {
  id: string; roomId: string; agentId: string; command: string; cwd: string; background: boolean;
  status: 'awaiting_approval' | 'denied' | 'running' | 'exited' | 'stopped' | 'interrupted';
  exitCode: number | null; outputBytes: number; outputTruncated: boolean; createdAt: number; startedAt: number | null; endedAt: number | null;
};
export type FolderState = {
  isOpen: boolean;
  holder: { turn: number; agentId: string; taskId: string | null } | null;
  waiting: { agentId: string; taskId: string | null; since: number }[];
};
export type Sent = {
  message: Message;
  /** Names of the agents that answer. */
  answering: string[];
  /** Set if the message started the room. */
  started?: { branch: string; startBranch: string };
};
export type TurnOutput = { turnId: string; agentId: string; kind: 'text' | 'tool' | 'error'; text: string; at: number };
export type RoomSnapshot = {
  room: Room; agents: Agent[]; tasks: Task[]; messages: Message[]; usage: AgentUsage[]; folder: FolderState;
  approvals: Approval[]; hookChanges: HookChange[]; runs: Run[]; allowed: string[]; output: TurnOutput[];
  /** When the turn of each working agent began, by the agent's id. */
  workingSince: Record<string, number>; seq: number;
};
export type Product = {
  id: string; name: string; isStarted: boolean; isInstalled: boolean; /** Those with `auto` are the ones the model setting "auto" chooses from. */ models: { id: string; level: Level; auto?: boolean }[];
  notice: string | null; signIn: string | null; control: AgentControl; isBeingChecked: boolean; checkProblem: string | null;
};
export type JoinSteps = {
  sessionFile: string; program: { command: string; args: string[] }; settings: string;
  addCommands: { product: string; command: string }[]; commandLine: string; instruction: string; commandInstruction: string;
};
export type MergeResult = { ok: boolean; reason?: string; commit?: string; unfinished?: { id: string; title: string; status: string }[] };
/** `build` is missing from hubs before 2026-12-26. */
export type HubStatus = { version: string; build?: string; stopping: boolean; rooms: { id: string; name: string; projectPath: string; pausedReason: string | null; working: string[]; running: string[] }[] };
export type ModelChanges = { model?: string | null; effort?: string | null; level?: Level };

/** The hub refused, or can't be reached. The message is for the owner. */
export class ApiError extends Error {
  readonly code: HubErrorCode | 'unauthorized' | 'internal' | 'offline';
  constructor(code: ApiError['code'], message: string) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
  }
}

export type Api = ReturnType<typeof createApi>;

export function createApi({ url, token }: { url: string; token: string }) {
  async function request<T>(method: 'GET' | 'POST', path: string, body?: object): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (body) headers['content-type'] = 'application/json';
    let response: Response;
    try {
      response = await fetch(url + path, { method, headers, ...(body && { body: JSON.stringify(body) }) });
    } catch {
      throw new ApiError('offline', "The hub isn't answering. Start it again, then retry.");
    }
    const data = (await response.json().catch(() => null)) as { error?: ApiError['code']; message?: string } | null;
    if (!response.ok) throw new ApiError(data?.error ?? 'internal', data?.message ?? `The hub answered with status ${response.status}.`);
    return data as T;
  }
  const get = <T>(path: string) => request<T>('GET', path);
  const post = <T>(path: string, body?: object) => request<T>('POST', path, body);
  const at = (id: string) => encodeURIComponent(id);

  return {
    url,
    token,
    status: () => get<HubStatus>('/api/status'),
    signInLink: () => post<{ path: string }>('/api/sign-in-link'),
    stopHub: () => post<{ stopping: true }>('/api/stop'),
    refreshUsage: () => post<object>('/api/usage/refresh'),
    rooms: () => get<{ rooms: Room[] }>('/api/rooms').then(({ rooms }) => rooms),
    room: (id: string) => get<RoomSnapshot>(`/api/rooms/${at(id)}`),
    createRoom: (room: { name: string; projectPath: string; goal?: string }) => post<{ room: Room }>('/api/rooms', room).then(({ room }) => room),
    start: (id: string) => post<{ folder: { branch: string; startBranch: string } }>(`/api/rooms/${at(id)}/start`),
    closeRoom: (id: string) => post<{ branch: string; reason?: string }>(`/api/rooms/${at(id)}/close`),
    keep: (id: string) => post<object>(`/api/rooms/${at(id)}/keep`),
    merge: (id: string, evenIfUnfinished = false) => post<MergeResult>(`/api/rooms/${at(id)}/merge`, { evenIfUnfinished }),
    pauseRoom: (id: string) => post<object>(`/api/rooms/${at(id)}/pause`),
    resumeRoom: (id: string) => post<object>(`/api/rooms/${at(id)}/resume`),
    setGoal: (id: string, goal: string) => post<object>(`/api/rooms/${at(id)}/goal`, { goal }),
    forget: (id: string, command: string) => post<{ allowed: string[] }>(`/api/rooms/${at(id)}/forget-command`, { command }),
    notes: (id: string, file: NoteFile) => get<{ notes: Note[]; problem: string | null }>(`/api/rooms/${at(id)}/notes/${file}`),
    noteSettings: (id: string) => get<{ stayHere: boolean }>(`/api/rooms/${at(id)}/note-settings`),
    setNoteSettings: (id: string, stayHere: boolean) => post<{ stayHere: boolean }>(`/api/rooms/${at(id)}/note-settings`, { stayHere }),
    /** With `ask`, starts the room if needed, and one agent or all of them answer a message to the whole room. */
    send: (id: string, to: string, text: string, ask?: 'one' | 'all') => post<Sent>(`/api/rooms/${at(id)}/messages`, { to, text, ...(ask && { ask }) }),
    addTask: (id: string, task: { title: string; detail: string; size?: Size }) => post<{ task: Task }>(`/api/rooms/${at(id)}/tasks`, task),
    addAgent: (id: string, agent: { name: string; platform: string; roles: Role[]; mode: Agent['mode'] } & ModelChanges) =>
      post<{ agent: Agent; join: JoinSteps | null }>(`/api/rooms/${at(id)}/agents`, agent),
    changeAgent: (id: string, changes: ModelChanges) => post<{ agent: Agent }>(`/api/agents/${at(id)}`, changes),
    pauseAgent: (id: string) => post<object>(`/api/agents/${at(id)}/pause`),
    stopAgent: (id: string) => post<object>(`/api/agents/${at(id)}/stop`),
    resumeAgent: (id: string) => post<object>(`/api/agents/${at(id)}/resume`),
    removeAgent: (id: string) => post<object>(`/api/agents/${at(id)}/remove`),
    connectAgent: (id: string) => post<{ join: JoinSteps }>(`/api/agents/${at(id)}/connect`).then(({ join }) => join),
    disconnectAgent: (id: string) => post<object>(`/api/agents/${at(id)}/disconnect`),
    decide: (id: string, decision: 'approve' | 'deny', more: { always?: boolean; reason?: string } = {}) =>
      post<{ approval: Approval }>(`/api/approvals/${at(id)}`, { decision, ...more }),
    decideHook: (id: string, decision: 'keep' | 'discard', reason?: string) =>
      post<{ change: HookChange }>(`/api/hook-changes/${at(id)}`, { decision, ...(reason && { reason }) }),
    runOutput: (id: string, from = 0) => get<{ run: Run; from: number; next: number; text: string }>(`/api/runs/${at(id)}/output?from=${from}`),
    typeInto: (id: string, text: string) => post<object>(`/api/runs/${at(id)}/input`, { text }),
    resizeRun: (id: string, cols: number, rows: number) => post<object>(`/api/runs/${at(id)}/size`, { cols, rows }),
    stopRun: (id: string) => post<object>(`/api/runs/${at(id)}/stop`),
    diff: (taskId: string) => get<{ commits: { commit: string; agentId: string; summary: string; at: number }[]; text: string; cut: boolean }>(`/api/tasks/${at(taskId)}/diff`),
    reopen: (taskId: string) => post<object>(`/api/tasks/${at(taskId)}/reopen`),
    assign: (taskId: string, agentId: string) => post<object>(`/api/tasks/${at(taskId)}/assign`, { agentId }),
    products: () => get<{ products: Product[]; problems: { file: string; message: string }[] }>('/api/products'),
    checkProduct: (id: string, model?: string) => post<object>(`/api/products/${at(id)}/check`, model ? { model } : {}),
    confirmProduct: (id: string, seen: string) => post<{ control: AgentControl }>(`/api/products/${at(id)}/confirm`, { seen }),
  };
}
