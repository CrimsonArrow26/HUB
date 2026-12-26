import type { AgentUsage, Platform, UsageLimit } from '../shared/types.ts';
import type { AgentAdapter, Usage } from './adapters/types.ts';
import { createMessages } from './messages.ts';
import { localTime } from './notes.ts';
import { createRooms, type Ctx } from './rooms.ts';
import { createTasks } from './tasks.ts';

export type Adapters = ReadonlyMap<Platform, AgentAdapter>;

export type Availability =
  | { available: true }
  /** `until` is when the hub tries the agent again. */
  | { available: false; until: number; reason: string };

export type UsageStore = {
  /** Saves the account limits a product reported. Limits it leaves out keep their last figure. */
  record(platform: Platform, usage: Usage): void;
  /** For a usage event during a turn: the account limits, and the agent's own context size and cost. */
  recordTurn(agentId: string, usage: Usage): void;
  /** One entry per agent, in the order they joined. */
  list(roomId: string): AgentUsage[];
  /** Whether a usage limit stops the agent. It says nothing about pauses, failures or current work. */
  availability(agentId: string): Availability;
  /**
   * The account limit that matters most to the router, or null if none is reported: the one the agent waits
   * for, otherwise the fullest. Limits of a single model are left out, as they are in `availability`.
   */
  fullest(agentId: string): { label: string; usedPercent: number; resetsAt: number | null } | null;
  /** Forgets figures whose window is over and announces agents that are available again. Call it from time to time. */
  expire(): void;
  /** Asks the products that can report their limits without a turn. */
  poll(): Promise<void>;
};

const WARN_PERCENT = 90;
/** Without a reset time, a used-up limit is tried again after this long. */
const RETRY_MS = 60 * 60 * 1000;
/** Reports of one window may give slightly different reset times. */
const SAME_WINDOW_MS = 10 * 60 * 1000;

type Row = UsageLimit & { limitedUntil: number | null; warned: number };

export function createUsage(ctx: Ctx, adapters: Adapters = new Map()): UsageStore {
  const { db, events, now } = ctx;
  const rooms = createRooms(ctx);
  const messages = createMessages(ctx);
  const tasks = createTasks(ctx);
  const selectRows = db.sql.prepare(`
    SELECT label, used_percent AS usedPercent, resets_at AS resetsAt, reported_at AS reportedAt,
      limited_until AS limitedUntil, warned
    FROM usage WHERE platform = ? ORDER BY rowid
  `);
  const saveRow = db.sql.prepare(`
    INSERT INTO usage (platform, label, used_percent, resets_at, reported_at, limited_until, warned)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET used_percent = excluded.used_percent, resets_at = excluded.resets_at,
      reported_at = excluded.reported_at, limited_until = excluded.limited_until, warned = excluded.warned
  `);
  const deletePassed = db.sql.prepare('DELETE FROM usage WHERE platform = ? AND resets_at <= ?');
  const clearRetried = db.sql.prepare('UPDATE usage SET limited_until = NULL WHERE platform = ? AND limited_until <= ?');
  const selectPassed = db.sql.prepare('SELECT DISTINCT platform FROM usage WHERE resets_at <= ? OR limited_until <= ?');
  const selectRooms = db.sql.prepare('SELECT DISTINCT room_id AS id FROM agents WHERE platform = ? ORDER BY room_id');
  const selectSession = db.sql.prepare(
    'SELECT context_used AS contextUsed, context_size AS contextSize, cost FROM agent_usage WHERE agent_id = ?',
  );
  const saveSession = db.sql.prepare(`
    INSERT INTO agent_usage (agent_id, context_used, context_size, cost) VALUES (?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET context_used = excluded.context_used, context_size = excluded.context_size, cost = excluded.cost
  `);

  const rowsOf = (platform: Platform) => selectRows.all(platform) as Row[];
  const roomsWith = (platform: Platform) => selectRooms.all(platform).map((row) => String(row.id));

  function session(agentId: string): Pick<AgentUsage, 'contextUsed' | 'contextSize' | 'cost'> {
    const row = selectSession.get(agentId);
    return row ? ({ ...row } as ReturnType<typeof session>) : { contextUsed: null, contextSize: null, cost: null };
  }

  function list(roomId: string): AgentUsage[] {
    const at = now();
    return rooms.agents(roomId).map(({ id, platform }) => {
      const limits = rowsOf(platform)
        .filter((row) => !hasPassed(row, at))
        .map(({ label, usedPercent, resetsAt, reportedAt }) => ({ label, usedPercent, resetsAt, reportedAt }));
      return { agentId: id, platform, limits: limits.length > 0 ? limits : null, ...session(id) };
    });
  }

  /** Makes a change to a platform's figures and tells its rooms what is different. Returns whether anything is. */
  function update(platform: Platform, change: (before: Row[]) => void): boolean {
    return db.tx(() => {
      const before = rowsOf(platform);
      change(before);
      deletePassed.run(platform, now());
      clearRetried.run(platform, now());
      const after = rowsOf(platform);
      if (figures(before) === figures(after)) return false;

      const limitedUntil = latest(after);
      const limitChanged = limitedUntil !== latest(before);
      for (const roomId of roomsWith(platform)) {
        for (const agent of limitChanged ? rooms.agents(roomId) : []) {
          if (agent.platform !== platform) continue;
          events.append(roomId, 'agent.updated', { agent });
          // The hub can't tell what a session the owner opened is doing, so that one keeps its task.
          if (limitedUntil !== null && agent.mode === 'hub') tasks.release(agent.id);
        }
        events.append(roomId, 'usage.updated', { usage: list(roomId) });
      }
      return true;
    });
  }

  function record(platform: Platform, usage: Usage): boolean {
    return update(platform, (before) => {
      const at = now();
      for (const limit of readLimits(usage)) {
        const { label, usedPercent, resetsAt } = limit;
        const old = before.find((row) => row.label === label);
        const isWarned = old?.warned === 1 && isSameWindow(old, limit, at);
        const isUsedUp = usedPercent >= 100 && coversAccount(label) && !hasPassed(limit, at);
        const limitedUntil = isUsedUp ? (resetsAt ?? at + RETRY_MS) : null;
        const warnNow = !isWarned && usedPercent >= WARN_PERCENT && !hasPassed(limit, at) && roomsWith(platform).length > 0;
        saveRow.run(platform, label, usedPercent, resetsAt, at, limitedUntil, isWarned || warnNow ? 1 : 0);
        if (warnNow) warn(platform, limit, limitedUntil);
      }
    });
  }

  function warn(platform: Platform, { label, usedPercent, resetsAt }: Limit, limitedUntil: number | null): void {
    // Rounded down, so 99.6% doesn't look used up.
    const used = `${Math.floor(usedPercent)}% of the "${label}" usage limit is used.`;
    const next =
      limitedUntil !== null
        ? `Those the hub started wait until ${localTime(limitedUntil)}, and their tasks go back for other agents.`
        : resetsAt !== null ? `It resets at ${localTime(resetsAt)}.` : 'The reset time is not reported.';
    for (const roomId of roomsWith(platform)) {
      const names = rooms.agents(roomId).filter((agent) => agent.platform === platform).map((agent) => agent.name).join(', ');
      messages.send({ roomId, from: 'hub', to: 'user', text: `${used} Agents on this account: ${names}. ${next}` });
    }
  }

  return {
    list,
    record: (platform, usage) => void record(platform, usage),
    recordTurn(agentId, usage) {
      db.tx(() => {
        const { roomId, platform } = rooms.agent(agentId);
        const before = session(agentId);
        const after = {
          contextUsed: readCount(usage.contextUsed) ?? before.contextUsed,
          contextSize: readCount(usage.contextSize) ?? before.contextSize,
          cost: usage.cost === undefined ? before.cost : oneLine(usage.cost) || before.cost,
        };
        const changed = JSON.stringify(after) !== JSON.stringify(before);
        if (changed) saveSession.run(agentId, after.contextUsed, after.contextSize, after.cost);
        const isAnnounced = record(platform, usage);
        if (changed && !isAnnounced) events.append(roomId, 'usage.updated', { usage: list(roomId) });
      });
    },
    availability(agentId) {
      const { platform, limitedUntil: until } = rooms.agent(agentId);
      if (until === null) return { available: true };
      const label = rowsOf(platform).find((row) => row.limitedUntil === until)?.label;
      return { available: false, until, reason: `The "${label}" usage limit is used up until ${localTime(until)}.` };
    },
    fullest(agentId) {
      const { platform, limitedUntil } = rooms.agent(agentId);
      const rows = rowsOf(platform).filter((row) => coversAccount(row.label) && !hasPassed(row, now()));
      const waitedFor = limitedUntil === null ? undefined : rows.find((row) => row.limitedUntil === limitedUntil);
      if (waitedFor) return { label: waitedFor.label, usedPercent: waitedFor.usedPercent, resetsAt: limitedUntil };
      // A used-up figure that no longer stops the agent is due for another try, so it says nothing now.
      const [first] = rows.filter((row) => row.usedPercent < 100).toSorted((a, b) => b.usedPercent - a.usedPercent);
      return first ? { label: first.label, usedPercent: first.usedPercent, resetsAt: first.resetsAt } : null;
    },
    expire() {
      const at = now();
      for (const { platform } of selectPassed.all(at, at)) update(String(platform), () => {});
    },
    async poll() {
      const inUse = [...adapters].filter(([platform, adapter]) => adapter.usage && roomsWith(platform).length > 0);
      await Promise.all(
        inUse.map(async ([platform, adapter]) => {
          try {
            const usage = await adapter.usage?.();
            // The hub may have closed while the product was answering.
            if (usage && db.sql.isOpen) record(platform, usage);
          } catch (error) {
            console.error(`Asking ${platform} for its usage limits failed:`, error);
          }
        }),
      );
    },
  };
}

type Limit = { label: string; usedPercent: number; resetsAt: number | null };

/** Skips figures that aren't numbers. Of two limits with the same label, the fuller one counts. */
function readLimits({ limits }: Usage): Limit[] {
  const read = new Map<string, Limit>();
  for (const { label, usedPercent, resetsAt } of limits) {
    if (!Number.isFinite(usedPercent)) continue;
    const limit = {
      label: oneLine(label) || 'Limit',
      usedPercent: Math.min(100, Math.max(0, usedPercent)),
      resetsAt: typeof resetsAt === 'number' && Number.isFinite(resetsAt) ? Math.round(resetsAt) : null,
    };
    if ((read.get(limit.label)?.usedPercent ?? -1) < limit.usedPercent) read.set(limit.label, limit);
  }
  return [...read.values()];
}

function readCount(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

function oneLine(text: string): string {
  return text.replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, 100);
}

/** Adapters write a limit for one model or feature as "7 days, Opus". It doesn't stop the account's other models. */
function coversAccount(label: string): boolean {
  return !label.includes(',');
}

function hasPassed({ resetsAt }: { resetsAt: number | null }, at: number): boolean {
  return resetsAt !== null && resetsAt <= at;
}

function isSameWindow(old: Limit, next: Limit, at: number): boolean {
  if (hasPassed(old, at)) return false;
  // Without reset times, dropping below the warning is the only sign of a new window.
  if (old.resetsAt === null || next.resetsAt === null) return next.usedPercent >= WARN_PERCENT;
  return Math.abs(next.resetsAt - old.resetsAt) <= SAME_WINDOW_MS;
}

/** Everything but the time of the report and whether the owner was warned. */
function figures(rows: Row[]): string {
  return JSON.stringify(rows.map(({ label, usedPercent, resetsAt, limitedUntil }) => [label, usedPercent, resetsAt, limitedUntil]));
}

function latest(rows: Row[]): number | null {
  return rows.reduce<number | null>((max, { limitedUntil }) => (limitedUntil !== null && limitedUntil > (max ?? 0) ? limitedUntil : max), null);
}
