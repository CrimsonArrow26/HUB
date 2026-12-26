import type { Platform, UsageLimit } from '../shared/types.ts';
import { createRooms, type Ctx } from './rooms.ts';

/** A stored figure. `limitedUntil` is set while the limit stops every agent of the platform. */
export type LimitRow = UsageLimit & { limitedUntil: number | null; warned: number };

/** Reads the stored usage limits. Separate from usage.ts, which frees tasks, so that tasks.ts can use it. */
export type Limits = {
  of(platform: Platform): LimitRow[];
  /**
   * The account limit that matters most to the router, or null if none is reported: the one the agent waits
   * for, otherwise the fullest. Limits of a single model are left out, because they don't stop the account.
   */
  fullest(agentId: string): { label: string; usedPercent: number; resetsAt: number | null } | null;
};

export function createLimits(ctx: Ctx): Limits {
  const { db, now } = ctx;
  const rooms = createRooms(ctx);
  const selectRows = db.sql.prepare(`
    SELECT label, used_percent AS usedPercent, resets_at AS resetsAt, reported_at AS reportedAt,
      limited_until AS limitedUntil, warned
    FROM usage WHERE platform = ? ORDER BY rowid
  `);
  const of = (platform: Platform) => selectRows.all(platform) as LimitRow[];

  return {
    of,
    fullest(agentId) {
      const { platform, limitedUntil } = rooms.agent(agentId);
      const rows = of(platform).filter((row) => coversAccount(row.label) && !hasPassed(row, now()));
      const waitedFor = limitedUntil === null ? undefined : rows.find((row) => row.limitedUntil === limitedUntil);
      if (waitedFor) return { label: waitedFor.label, usedPercent: waitedFor.usedPercent, resetsAt: limitedUntil };
      // A used-up figure that no longer stops the agent is due for another try, so it says nothing now.
      const [first] = rows.filter((row) => row.usedPercent < 100).toSorted((a, b) => b.usedPercent - a.usedPercent);
      return first ? { label: first.label, usedPercent: first.usedPercent, resetsAt: first.resetsAt } : null;
    },
  };
}

/** Adapters write a limit for one model or feature as "7 days, Opus". It doesn't stop the account's other models. */
export function coversAccount(label: string): boolean {
  return !label.includes(',');
}

export function hasPassed({ resetsAt }: { resetsAt: number | null }, at: number): boolean {
  return resetsAt !== null && resetsAt <= at;
}
