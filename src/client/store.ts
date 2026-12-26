import type { Agent, AgentUsage, Approval, HookChange, HubEvent, Message, Room, Task } from '../shared/types.ts';
import type { Api, FolderState, RoomSnapshot, Run, TurnOutput } from './api.ts';

export type RoomState = RoomSnapshot & { connection: 'connecting' | 'live' | 'lost' };

export type RoomClient = {
  /** Null until the first answer. A new object after each change, so interfaces can compare. */
  state(): RoomState | null;
  /** Called after each change. Returns how to stop. */
  subscribe(fn: () => void): () => void;
  /** Every event in order, also those of `run.output`, which change nothing in the state but the run's size. */
  onEvent(fn: (event: HubEvent) => void): () => void;
  close(): void;
};

const KEEP_MESSAGES = 500;
/** Enough for the whole of a long turn, also when a text arrives in many pieces. */
const KEEP_OUTPUT = 2000;
const KEEP_RUNS = 100;
const RETRY_MS = [250, 500, 1000, 2000, 5000];

/** Follows a room. After a lost connection it goes on from the last event, so nothing is missed or doubled. */
export function connectRoom(api: Api, roomId: string, onProblem: (error: Error) => void = () => {}): RoomClient {
  const listeners = new Set<() => void>();
  const eventListeners = new Set<(event: HubEvent) => void>();
  let state: RoomState | null = null;
  let socket: WebSocket | undefined;
  let attempts = 0;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let told: ReturnType<typeof setTimeout> | undefined;

  /** Many events can come at once, for example after a reconnect, and then one redraw is enough. */
  function changed(): void {
    told ??= setTimeout(() => {
      told = undefined;
      for (const fn of [...listeners]) fn();
    }, 16);
  }

  async function connect(): Promise<void> {
    try {
      state ??= { ...(await api.room(roomId)), connection: 'connecting' };
    } catch (error) {
      onProblem(error as Error);
      return retry();
    }
    if (closed) return;
    changed();
    const url = `${api.url.replace(/^http/, 'ws')}/ws?room=${encodeURIComponent(roomId)}&after=${state.seq}`;
    // A browser can't set headers on a WebSocket, so the token goes in as a protocol.
    socket = new WebSocket(url, ['agent-hub', `agent-hub.token.${api.token}`]);
    socket.onopen = () => {
      attempts = 0;
      setConnection('live');
    };
    socket.onmessage = ({ data }) => {
      const event = JSON.parse(String(data)) as HubEvent;
      if (!state || event.seq <= state.seq) return;
      state = { ...apply(state, event), seq: event.seq };
      changed();
      for (const fn of [...eventListeners]) fn(event);
    };
    socket.onclose = () => {
      setConnection('lost');
      retry();
    };
  }

  function setConnection(connection: RoomState['connection']): void {
    if (!state || closed) return;
    state = { ...state, connection };
    changed();
  }

  function retry(): void {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(() => void connect(), RETRY_MS[Math.min(attempts++, RETRY_MS.length - 1)]);
  }

  void connect();
  return {
    state: () => state,
    subscribe(fn) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    onEvent(fn) {
      eventListeners.add(fn);
      return () => void eventListeners.delete(fn);
    },
    close() {
      closed = true;
      clearTimeout(timer);
      clearTimeout(told);
      socket?.close();
    },
  };
}

function apply(state: RoomState, { type, data, at }: HubEvent): RoomState {
  switch (type) {
    case 'room.updated':
      return { ...state, room: data.room as Room };
    case 'agent.updated': {
      const agent = data.agent as Agent;
      const { [agent.id]: since = at, ...others } = state.workingSince;
      return { ...state, agents: put(state.agents, agent), workingSince: agent.status === 'working' ? { ...others, [agent.id]: since } : others };
    }
    case 'task.updated':
      return { ...state, tasks: put(state.tasks, data.task as Task) };
    case 'message.created':
      return { ...state, messages: [...state.messages, data.message as Message].slice(-KEEP_MESSAGES) };
    case 'usage.updated':
      return { ...state, usage: data.usage as AgentUsage[] };
    case 'folder_turn.updated':
      return { ...state, folder: { isOpen: data.isOpen as boolean, holder: data.holder as FolderState['holder'], waiting: data.waiting as FolderState['waiting'] } };
    case 'turn.output':
      return { ...state, output: [...state.output, { ...(data as TurnOutput), at }].slice(-KEEP_OUTPUT) };
    case 'approval.updated': {
      const approval = data.approval as Approval;
      const approvals = put(state.approvals, approval).filter(({ status }) => status === 'pending');
      return { ...state, approvals };
    }
    case 'hook_change.updated': {
      const hookChanges = put(state.hookChanges, data.change as HookChange).filter(({ status }) => status === 'pending' || status === 'keeping');
      return { ...state, hookChanges };
    }
    case 'run.created':
    case 'run.updated': {
      const run = data.run as Run;
      const isKnown = state.runs.some(({ id }) => id === run.id);
      return { ...state, runs: isKnown ? put(state.runs, run) : [run, ...state.runs].filter(({ status }, index) => index < KEEP_RUNS || status === 'running' || status === 'awaiting_approval') };
    }
    case 'run.output':
      return { ...state, runs: state.runs.map((run) => (run.id === data.runId ? { ...run, outputBytes: Number(data.to) } : run)) };
    default:
      return state;
  }
}

function put<T extends { id: string }>(list: T[], item: T): T[] {
  return list.some(({ id }) => id === item.id) ? list.map((known) => (known.id === item.id ? item : known)) : [...list, item];
}
