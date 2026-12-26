import { levels, type Level, type Platform, type Role, type Size } from '../shared/types.ts';

export { levels };

export type Candidate = {
  id: string;
  name: string;
  platform: Platform;
  roles: Role[];
  /** With `isAuto`, the strongest it can work at. */
  level: Level;
  /** Its model is chosen for each task, so it can also work at any lower level. */
  isAuto?: boolean;
  /** `out` is paused, failed or away, and may come back. Leave stopped agents out of the list. */
  state: 'free' | 'busy' | 'out';
  /** Its fullest limit, or null if it doesn't report any. */
  limit: { label: string; usedPercent: number; resetsAt: number | null } | null;
  /** When it last took a task. */
  lastTaskAt: number | null;
};

export type Stage = {
  role: Role;
  /** Null until someone suggests one. */
  size: Size | null;
  builder: { id: string; platform: Platform } | null;
  /** The task is back with the builder after a review or test. */
  changesRequested?: boolean;
  /** Agents that were given this stage and didn't claim it in time. */
  passedOver?: string[];
  /** Who has the stage now. It keeps it when nobody is a better fit, so work doesn't move between equals. */
  assignedTo?: string | null;
};

export type Choice =
  | { agentId: string; reason: string; /** No agent in the room is as strong as this work needs. */ belowLevel: boolean }
  | {
      agentId: null;
      reason: string;
      /** `role`: nobody has the role. `limit`: everyone able is at a limit. `out`: everyone able is paused, failed or away. */
      missing: 'role' | 'limit' | 'out';
      /** The first reset, if the agents report one. */
      waitUntil: number | null;
    };

/** From here on, a strong agent is kept for work only it can do. */
const KEEP_FROM_PERCENT = 80;
const FULL_PERCENT = 100;
const MAX_PASSES = 3;

const levelTable: Record<Role, Record<Size, Level>> = {
  planner: { light: 'standard', standard: 'strong', major: 'strong' },
  builder: { light: 'light', standard: 'standard', major: 'strong' },
  reviewer: { light: 'standard', standard: 'standard', major: 'strong' },
  tester: { light: 'light', standard: 'light', major: 'standard' },
};

export function levelNeeded(role: Role, size: Size | null): Level {
  return levelTable[role][size ?? 'standard'];
}

/** One step up, for a task that keeps coming back. */
export function largerSize(size: Size | null): Size {
  return size === 'light' ? 'standard' : 'major';
}

/** The effort for one turn. `auto` follows the size of the task. */
export function effortFor(effort: string | null, size: Size | null): string | undefined {
  if (effort !== 'auto') return effort ?? undefined;
  return { light: 'low', standard: 'medium', major: 'high' }[size ?? 'standard'];
}

/**
 * The product's model for one turn of an agent whose model is `auto`: at the level the work needs, or the closest below
 * it, and never above `highest`. Undefined, the product's default, if the hub knows none.
 */
export function modelFor(models: { id: string; level: Level; auto?: boolean }[], needed: Level, highest: Level): string | undefined {
  const most = Math.min(levels.indexOf(needed), levels.indexOf(highest));
  const known = models.filter(({ auto }) => auto).toSorted((a, b) => levels.indexOf(b.level) - levels.indexOf(a.level));
  return (known.find(({ level }) => levels.indexOf(level) <= most) ?? known.at(-1))?.id;
}

const fitted = (agent: Candidate, wanted: Level): Candidate => (agent.isAuto && rank(agent) > levels.indexOf(wanted) ? { ...agent, level: wanted } : agent);

/** Chooses who does a stage, by the rules in docs/routing.md. The order of `agents` makes no difference. */
export function pickAgent(stage: Stage, agents: Candidate[]): Choice {
  const { role, builder, passedOver = [] } = stage;
  const checking = role === 'reviewer' || role === 'tester';
  const wanted = levelNeeded(role, stage.size);
  const suitable = agents.map((agent) => fitted(agent, wanted)).filter((agent) => agent.roles.includes(role) && !(checking && agent.id === builder?.id));
  if (suitable.length === 0) {
    const others = agents.some((agent) => agent.roles.includes(role));
    const reason = others ? `The only ${role} built this task, and nobody checks their own work.` : `No agent here is a ${role}.`;
    return { agentId: null, reason, missing: 'role', waitUntil: null };
  }

  const strongest = levels[Math.max(...suitable.map(rank))]!;
  const belowLevel = levels.indexOf(strongest) < levels.indexOf(wanted);
  const needed = belowLevel ? strongest : wanted;
  const able = suitable.filter((agent) => rank(agent) >= levels.indexOf(needed));

  const usable = able.filter((agent) => agent.state !== 'out' && !isFull(agent));
  const fresh = usable.filter((agent) => !passedOver.includes(agent.id));
  // With nobody else to ask, the same agent is asked again.
  const pool = fresh.length > 0 ? fresh : usable;
  if (pool.length === 0) return nobody(able, needed, role);

  const atLevel = pool.filter((agent) => agent.level === needed);
  const stronger = pool.filter((agent) => agent.level !== needed);
  const spare = stronger.filter((agent) => !isKept(agent));
  const previous = stage.changesRequested ? [...atLevel, ...spare].find((agent) => agent.id === builder?.id) : undefined;
  const groups = [
    previous ? [previous] : [],
    atLevel.some(isFree) ? atLevel : [],
    spare.some(isFree) ? spare : [],
    atLevel,
    spare,
    stronger,
  ];
  const group = groups.find((members) => members.length > 0)!;
  const chosen = group.toSorted(
    (a, b) =>
      (role === 'reviewer' ? sameCompany(a) - sameCompany(b) : 0) ||
      Number(isFree(b)) - Number(isFree(a)) ||
      Number(b.id === stage.assignedTo) - Number(a.id === stage.assignedTo) ||
      usageOrder(a) - usageOrder(b) ||
      (a.lastTaskAt ?? -1) - (b.lastTaskAt ?? -1) ||
      (a.id < b.id ? -1 : 1),
  )[0]!;

  const why = [`${chosen.name}: ${chosen.level}${chosen.isAuto ? ' model' : ''}`];
  if (chosen === previous) why.push('built this task');
  else if (belowLevel) why.push(`the strongest ${role} here, though this work suits a ${wanted} one`);
  else if (chosen.level !== needed) why.push(`no ${needed} ${role} is free`);
  if (chosen.state === 'busy') why.push('busy, so this comes next');
  why.push(describeLimit(chosen));
  return { agentId: chosen.id, reason: `${why.join(', ')}.`, belowLevel };

  function sameCompany(agent: Candidate): number {
    return Number(agent.platform === builder?.platform);
  }
}

/** A free agent for a read-only question, or null. Strong agents are never interrupted for one. */
export function pickHelper(askerId: string, agents: Candidate[]): Candidate | null {
  const helpers = agents.map((agent) => fitted(agent, 'light')).filter(
    (agent) => agent.id !== askerId && isFree(agent) && !isFull(agent) && agent.level !== 'strong',
  );
  return (
    helpers.toSorted(
      (a, b) =>
        rank(a) - rank(b) ||
        usageOrder(a) - usageOrder(b) ||
        (a.lastTaskAt ?? -1) - (b.lastTaskAt ?? -1) ||
        (a.id < b.id ? -1 : 1),
    )[0] ?? null
  );
}

export type Waiting = {
  agentId: string;
  changesRequested: boolean;
  /** How many unfinished tasks depend on the one it wants the turn for. */
  unblocks: number;
  since: number;
  /** How often a later arrival has gone first. */
  passes: number;
};

/** Who gets the folder turn next, and whose `passes` go up by one because of it. */
export function nextTurn(queue: Waiting[]): { agentId: string; passed: string[] } | null {
  const oldestFirst = queue.toSorted((a, b) => a.since - b.since || (a.agentId < b.agentId ? -1 : 1));
  const next =
    oldestFirst.find((entry) => entry.passes >= MAX_PASSES) ??
    oldestFirst.find((entry) => entry.changesRequested) ??
    oldestFirst.find((entry) => entry.unblocks > 0) ??
    oldestFirst[0];
  if (!next) return null;
  return { agentId: next.agentId, passed: oldestFirst.slice(0, oldestFirst.indexOf(next)).map((entry) => entry.agentId) };
}

function nobody(able: Candidate[], needed: Level, role: Role): Choice {
  const names = able.map((agent) => agent.name).toSorted().join(', ');
  const kind = `${needed === 'strong' ? 'strong' : `${needed} or stronger`} ${role}`;
  const full = able.filter((agent) => agent.state !== 'out' && isFull(agent));
  if (full.length === 0) {
    return { agentId: null, reason: `Every ${kind} is paused, failed or away: ${names}.`, missing: 'out', waitUntil: null };
  }
  const resets = full.flatMap((agent) => agent.limit?.resetsAt ?? []);
  return {
    agentId: null,
    reason: `No ${kind} is available, because of usage limits: ${full.map((agent) => agent.name).toSorted().join(', ')}.`,
    missing: 'limit',
    waitUntil: resets.length > 0 ? Math.min(...resets) : null,
  };
}

const rank = (agent: Candidate) => levels.indexOf(agent.level);
const isFree = (agent: Candidate) => agent.state === 'free';
const isFull = ({ limit }: Candidate) => limit !== null && limit.usedPercent >= FULL_PERCENT;
const isKept = ({ limit }: Candidate) => limit !== null && limit.usedPercent >= KEEP_FROM_PERCENT;

/** Agents without figures come after those below 80% and before the rest. */
const usageOrder = ({ limit }: Candidate) => limit?.usedPercent ?? KEEP_FROM_PERCENT - 0.001;

function describeLimit({ limit }: Candidate): string {
  return limit ? `${Math.round(limit.usedPercent)}% of its limit used (${limit.label})` : 'usage not reported';
}
