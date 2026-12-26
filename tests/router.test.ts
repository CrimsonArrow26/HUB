import { describe, expect, test } from 'vitest';
import {
  effortFor, largerSize, levelNeeded, modelFor, nextTurn, pickAgent, pickHelper, type Candidate, type Stage, type Waiting,
} from '../src/server/router.ts';
import { roles } from '../src/shared/types.ts';

const agent = (id: string, more: Partial<Candidate> = {}): Candidate => ({
  id, name: id, platform: 'acme', roles: [...roles], level: 'standard', state: 'free', limit: null, lastTaskAt: null, ...more,
});
const used = (usedPercent: number, resetsAt: number | null = 5000) => ({ label: '7 days', usedPercent, resetsAt });
const stage = (role: Stage['role'], size: Stage['size'], more: Partial<Stage> = {}): Stage => ({ role, size, builder: null, ...more });

const strong = agent('strong', { level: 'strong' });
const standard = agent('standard');
const light = agent('light', { level: 'light' });

describe('level needed', () => {
  test('level needed for every stage and size', () => {
    const table = roles.map((role) => [role, ...([null, 'light', 'standard', 'major'] as const).map((size) => levelNeeded(role, size))]);
    expect(table).toEqual([
      ['planner', 'strong', 'standard', 'strong', 'strong'],
      ['builder', 'standard', 'light', 'standard', 'strong'],
      ['reviewer', 'standard', 'standard', 'standard', 'strong'],
      ['tester', 'light', 'light', 'light', 'standard'],
    ]);
  });

  test('task sent back moves up one size, and auto effort follows the size', () => {
    expect([null, 'light', 'standard', 'major'].map((size) => largerSize(size as Stage['size']))).toEqual(['major', 'standard', 'major', 'major']);
    expect(([null, 'light', 'standard', 'major'] as const).map((size) => effortFor('auto', size))).toEqual(['medium', 'low', 'medium', 'high']);
    expect([effortFor('xhigh', 'light'), effortFor(null, 'major')]).toEqual(['xhigh', undefined]);
  });
});

describe('choosing the model', () => {
  const models = (['light', 'standard', 'strong'] as const).flatMap((level) => [{ id: `other-${level}`, level }, { id: level, level, auto: true }]);

  test('auto takes the model at the level needed, never above the agent\'s own', () => {
    expect((['light', 'standard', 'strong'] as const).map((needed) => modelFor(models, needed, 'strong'))).toEqual(['light', 'standard', 'strong']);
    expect(modelFor(models, 'strong', 'standard')).toBe('standard');
    // Nothing that small: the closest there is.
    expect(modelFor(models.filter(({ level }) => level !== 'light'), 'light', 'strong')).toBe('standard');
    expect(modelFor([{ id: 'other', level: 'light' }], 'light', 'strong')).toBeUndefined();
  });

  test('an auto agent counts at the level the work needs', () => {
    const big = agent('big', { level: 'strong', isAuto: true });
    const small = agent('small', { isAuto: true });
    // Equal for light work, so the one with more of its limit left gets it.
    expect(pickAgent(stage('builder', 'light'), [big, { ...small, limit: used(10) }])).toMatchObject({ agentId: 'small', reason: 'small: light model, 10% of its limit used (7 days).' });
    expect(pickAgent(stage('builder', 'light'), [{ ...big, limit: used(10) }, small])).toMatchObject({ agentId: 'big' });
    expect(pickAgent(stage('builder', 'major'), [big, small])).toMatchObject({ agentId: 'big', belowLevel: false });
    expect(pickAgent(stage('builder', 'major'), [small])).toMatchObject({ agentId: 'small', belowLevel: true });
    expect(pickHelper('asker', [big])).toMatchObject({ id: 'big' });
  });
});

describe('choosing the agent', () => {
  test('major build goes to the strong agent, light build to the light one', () => {
    const all = [light, standard, strong];
    expect(pickAgent(stage('builder', 'major'), all)).toMatchObject({ agentId: 'strong', belowLevel: false });
    expect(pickAgent(stage('builder', 'standard'), all)).toMatchObject({ agentId: 'standard' });
    expect(pickAgent(stage('builder', 'light'), all)).toMatchObject({ agentId: 'light' });
  });

  test('a stronger agent helps out when nobody at the level is free', () => {
    const busy = { ...standard, state: 'busy' as const };
    expect(pickAgent(stage('builder', 'standard'), [busy, strong])).toMatchObject({
      agentId: 'strong', reason: 'strong: strong, no standard builder is free, usage not reported.',
    });
  });

  test('strong agent at 80% is kept for major work', () => {
    const busy = { ...standard, state: 'busy' as const };
    const at = (percent: number) => ({ ...strong, limit: used(percent) });
    expect(pickAgent(stage('builder', 'standard'), [busy, at(79)])).toMatchObject({ agentId: 'strong' });
    expect(pickAgent(stage('builder', 'standard'), [busy, at(80)])).toMatchObject({ agentId: 'standard' });
    expect(pickAgent(stage('builder', 'major'), [busy, at(99)])).toMatchObject({ agentId: 'strong' });
    // Nobody else can do this one.
    expect(pickAgent(stage('builder', 'standard'), [light, at(80)])).toMatchObject({ agentId: 'strong', belowLevel: false });
  });

  test('major work waits for the reset instead of going to a light agent', () => {
    const full = { ...strong, limit: used(100, 9000) };
    const other = agent('other', { level: 'strong', limit: used(100, 7000) });
    expect(pickAgent(stage('builder', 'major'), [light, standard, full, other])).toEqual({
      agentId: null, missing: 'limit', waitUntil: 7000,
      reason: 'No strong builder is available, because of usage limits: other, strong.',
    });
    const unknown = { ...strong, limit: used(100, null) };
    expect(pickAgent(stage('builder', 'major'), [unknown])).toMatchObject({ missing: 'limit', waitUntil: null });
  });

  test('a paused strong agent is waited for, not replaced by a weaker one', () => {
    const out = { ...strong, state: 'out' as const, limit: used(100) };
    expect(pickAgent(stage('builder', 'major'), [standard, out])).toEqual({
      agentId: null, missing: 'out', waitUntil: null, reason: 'Every strong builder is paused, failed or away: strong.',
    });
  });

  test('room without a strong agent uses its strongest and says so', () => {
    expect(pickAgent(stage('builder', 'major'), [light, standard])).toEqual({
      agentId: 'standard', belowLevel: true,
      reason: 'standard: standard, the strongest builder here, though this work suits a strong one, usage not reported.',
    });
  });

  test('only agents with the role are considered, and nobody checks their own work', () => {
    const builder = agent('b', { roles: ['builder'], level: 'strong' });
    expect(pickAgent(stage('tester', 'light'), [builder])).toMatchObject({ missing: 'role', reason: 'No agent here is a tester.' });
    const own = stage('reviewer', 'light', { builder: { id: 'standard', platform: 'acme' } });
    expect(pickAgent(own, [standard])).toMatchObject({ missing: 'role', reason: expect.stringContaining('own work') });
    expect(pickAgent(own, [standard, strong])).toMatchObject({ agentId: 'strong' });
    expect(pickAgent({ ...own, role: 'tester' }, [standard, light])).toMatchObject({ agentId: 'light' });
    expect(pickAgent({ ...own, role: 'builder', size: 'standard' }, [standard, strong])).toMatchObject({ agentId: 'standard' });
  });

  test('review prefers another company, even one that is busy', () => {
    const builder = { id: 'x', platform: 'acme' };
    const other = agent('z', { platform: 'other', limit: used(70) });
    expect(pickAgent(stage('reviewer', 'light', { builder }), [standard, other])).toMatchObject({ agentId: 'z' });
    expect(pickAgent(stage('reviewer', 'light', { builder }), [standard, { ...other, state: 'busy' }])).toMatchObject({ agentId: 'z' });
    // Testing has no such preference.
    expect(pickAgent(stage('tester', 'major', { builder }), [agent('a', { limit: used(10) }), other])).toMatchObject({ agentId: 'a' });
  });

  test('requested changes go back to the builder while it is able', () => {
    const builder = { id: 'strong', platform: 'acme' };
    const back = (size: Stage['size'], agents: Candidate[], id = 'strong') =>
      pickAgent(stage('builder', size, { builder: { ...builder, id }, changesRequested: true }), agents);
    expect(back('standard', [standard, { ...strong, state: 'busy' }])).toMatchObject({
      agentId: 'strong', reason: 'strong: strong, built this task, busy, so this comes next, usage not reported.',
    });
    expect(back('standard', [standard, { ...strong, limit: used(85) }])).toMatchObject({ agentId: 'standard' });
    // The task grew past the agent that built it.
    expect(back('major', [standard, strong], 'standard')).toMatchObject({ agentId: 'strong' });
  });

  test('prefers a free agent, then the least used, then the longest without a task', () => {
    const pick = (...agents: Candidate[]) => pickAgent(stage('builder', 'standard'), agents).agentId;
    expect(pick(agent('a', { state: 'busy', limit: used(1) }), agent('b', { limit: used(90) }))).toBe('b');
    expect(pick(agent('a', { limit: used(60) }), agent('b', { limit: used(20) }))).toBe('b');
    expect(pick(agent('a'), agent('b', { limit: used(79) }))).toBe('b');
    expect(pick(agent('a', { limit: used(80) }), agent('b'))).toBe('b');
    expect(pick(agent('a', { lastTaskAt: 20 }), agent('b', { lastTaskAt: 10 }), agent('c', { lastTaskAt: 30 }))).toBe('b');
    expect(pick(agent('a', { lastTaskAt: 0 }), agent('b'))).toBe('b');
  });

  test('an agent that did not claim is passed over, unless nobody else can do it', () => {
    const skip = (agents: Candidate[], ...passedOver: string[]) => pickAgent(stage('builder', 'standard', { passedOver }), agents);
    expect(skip([standard, strong], 'standard')).toMatchObject({ agentId: 'strong' });
    // Not a reason to use an agent below the level.
    expect(skip([standard, light], 'standard')).toMatchObject({ agentId: 'standard', belowLevel: false });
    expect(skip([standard, strong], 'standard', 'strong')).toMatchObject({ agentId: 'standard' });
  });

  test('the agent that has the stage keeps it unless another is a better fit', () => {
    const pick = (...agents: Candidate[]) => pickAgent(stage('builder', 'standard', { assignedTo: 'b' }), agents).agentId;
    expect(pick(agent('a', { limit: used(1) }), agent('b', { limit: used(70) }))).toBe('b');
    expect(pick(agent('a'), agent('b', { state: 'busy' }))).toBe('a');
    expect(pick(agent('a'), agent('b', { level: 'strong' }))).toBe('a');
  });

  test('same input always gives the same choice and reason, whatever the order', () => {
    const agents = [strong, light, standard, agent('b'), agent('a', { limit: used(40.4) }), agent('c', { state: 'busy' })];
    const input = JSON.stringify(agents);
    for (const role of roles) {
      for (const size of [null, 'light', 'standard', 'major'] as const) {
        expect(pickAgent(stage(role, size), agents.toReversed())).toEqual(pickAgent(stage(role, size), agents));
      }
    }
    expect(pickAgent(stage('builder', 'standard'), agents)).toMatchObject({
      agentId: 'a', reason: 'a: standard, 40% of its limit used (7 days).',
    });
    expect(JSON.stringify(agents)).toBe(input);
  });
});

describe('helpers', () => {
  test('helper question goes to a free light agent, never to a strong one', () => {
    expect(pickHelper('strong', [standard, light, strong])?.id).toBe('light');
    expect(pickHelper('strong', [standard, { ...light, state: 'busy' }])?.id).toBe('standard');
    expect(pickHelper('strong', [standard, { ...light, limit: used(100) }])?.id).toBe('standard');
    expect(pickHelper('light', [light, strong, { ...standard, state: 'out' }])).toBeNull();
  });
});

describe('order of turns', () => {
  const entry = (agentId: string, since: number, more: Partial<Waiting> = {}): Waiting => ({
    agentId, since, changesRequested: false, unblocks: 0, passes: 0, ...more,
  });

  test('requested changes, then tasks others wait for, then the longest wait', () => {
    const queue = [entry('new', 4), entry('old', 1), entry('needed', 3, { unblocks: 2 }), entry('changes', 5, { changesRequested: true })];
    expect(nextTurn(queue)).toEqual({ agentId: 'changes', passed: ['old', 'needed', 'new'] });
    expect(nextTurn(queue.slice(0, 3))).toEqual({ agentId: 'needed', passed: ['old'] });
    expect(nextTurn(queue.slice(0, 2))).toEqual({ agentId: 'old', passed: [] });
    expect(nextTurn([])).toBeNull();
  });

  test('nobody waits for the turn more than three passes', () => {
    let queue = [entry('a', 1), entry('b', 2)];
    const order: string[] = [];
    for (let time = 3; order.length < 10; time++) {
      queue.push(entry(`urgent-${time}`, time, { changesRequested: true }));
      const { agentId, passed } = nextTurn(queue)!;
      order.push(agentId);
      queue = queue
        .filter((waiting) => waiting.agentId !== agentId)
        .map((waiting) => (passed.includes(waiting.agentId) ? { ...waiting, passes: waiting.passes + 1 } : waiting));
      expect(Math.max(0, ...queue.map((waiting) => waiting.passes))).toBeLessThanOrEqual(3);
    }
    expect(order.slice(3, 5)).toEqual(['a', 'b']);
  });
});
