import type {
  AgentAdapter,
  PermissionDecision,
  PermissionRequest,
  TurnEvent,
  TurnFailureKind,
  TurnInput,
  TurnResult,
  Usage,
} from './types.ts';

/** What one turn does, in this order. An empty turn succeeds at once. */
export type FakeTurn = {
  events?: TurnEvent[];
  ask?: PermissionRequest;
  /** Waits until the test calls `letGo()` on the turn. */
  hold?: boolean;
  /** Sent as a text event. */
  reply?: string;
  fail?: { kind: TurnFailureKind; error?: string };
  /** The session the turn reports. By default it keeps the one it was given, or starts a new one. */
  sessionId?: string;
};

/**
 * A list gives one entry to each turn; later turns are empty. A function receives the turn and its
 * number, starting at 1, and can act as the agent before answering. If it throws, `runTurn` rejects.
 */
export type FakeScript = FakeTurn[] | ((input: TurnInput, number: number) => FakeTurn | Promise<FakeTurn>);

export type RecordedTurn = {
  input: TurnInput;
  decision?: PermissionDecision;
  /** Missing while the turn is running. */
  result?: TurnResult;
  aborted: boolean;
  /** Ends a hold, even one the turn hasn't reached yet. */
  letGo(): void;
};

export type FakeAdapter = AgentAdapter & {
  /** Every turn received, oldest first. */
  turns: RecordedTurn[];
  /** The agent id from each `release` call. */
  releases: string[];
  /** What `usage()` answers. Null, the default, means the product doesn't report it. */
  accountUsage: Usage | null;
  usage(): Promise<Usage | null>;
  /** Resolves once turn `number` has started, counting from 1. */
  started(number: number): Promise<RecordedTurn>;
};

/** An agent without a program, so tests decide exactly what each turn does and when it ends. */
export function fakeAdapter(script: FakeScript = []): FakeAdapter {
  const turns: RecordedTurn[] = [];
  const releases: string[] = [];
  const waiting: Array<{ number: number; resolve(turn: RecordedTurn): void }> = [];

  async function play(turn: RecordedTurn, number: number, held: Promise<void>): Promise<TurnResult> {
    const { input } = turn;
    const { signal } = input;
    const stopped = new Promise<'stopped'>((resolve) => {
      signal.addEventListener('abort', () => resolve('stopped'), { once: true });
    });
    const abort = (): TurnResult => {
      turn.aborted = true;
      return { ok: false, sessionId: input.sessionId, error: 'The turn was stopped.', kind: 'other' };
    };

    if (signal.aborted) return abort();
    const plan = await Promise.race([
      typeof script === 'function' ? script(input, number) : (script[number - 1] ?? {}),
      stopped,
    ]);
    if (plan === 'stopped' || signal.aborted) return abort();

    for (const event of plan.events ?? []) input.onEvent(event);
    if (plan.ask) {
      const decision = await Promise.race([input.onPermission(plan.ask), stopped]);
      if (decision === 'stopped') return abort();
      turn.decision = decision;
    }
    if (plan.hold) await Promise.race([held, stopped]);
    if (signal.aborted) return abort();

    if (plan.reply !== undefined) input.onEvent({ type: 'text', text: plan.reply });
    if (plan.fail) {
      const { kind, error = `The fake agent failed: ${kind}.` } = plan.fail;
      return { ok: false, sessionId: plan.sessionId ?? input.sessionId, error, kind };
    }
    return { ok: true, sessionId: plan.sessionId ?? input.sessionId ?? `fake-session-${number}` };
  }

  const adapter: FakeAdapter = {
    turns,
    releases,
    accountUsage: null,
    async usage() {
      return adapter.accountUsage;
    },
    async detect() {
      return { path: 'fake-agent', version: '1.0.0' };
    },
    async runTurn(input) {
      const { promise: held, resolve: letGo } = Promise.withResolvers<void>();
      const turn: RecordedTurn = { input, aborted: false, letGo };
      const number = turns.push(turn);
      for (const waiter of waiting) if (waiter.number === number) waiter.resolve(turn);
      turn.result = await play(turn, number, held);
      return turn.result;
    },
    async release(agentId) {
      releases.push(agentId);
    },
    started(number) {
      const turn = turns[number - 1];
      if (turn) return Promise.resolve(turn);
      return new Promise((resolve) => waiting.push({ number, resolve }));
    },
  };
  return adapter;
}
