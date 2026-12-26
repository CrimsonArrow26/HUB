import { mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { createAcpAdapter } from '../src/server/adapters/acp.ts';
import { fakeAdapter } from '../src/server/adapters/fake.ts';
import type { AgentAdapter, TurnInput } from '../src/server/adapters/types.ts';
import { createChecks, type CheckOptions, type ChecksOptions } from '../src/server/check.ts';
import type { AgentDefinition } from '../src/server/definitions.ts';
import type { AgentCheck, CheckStepId } from '../src/shared/types.ts';
import { codeOf, tempDir, testCtx } from './helpers.ts';

const fixture = join(import.meta.dirname, 'fixtures', 'check-agent.mjs');

function setup(options: Partial<ChecksOptions> = {}) {
  const dir = realpathSync.native(tempDir());
  const own = join(dir, 'agent');
  const temp = join(dir, 'temp');
  for (const folder of [own, temp]) mkdirSync(folder);
  const { db, now, clock } = testCtx(dir);
  const make = () => createChecks({ db, now, env: process.env, tempDir: temp, turnTimeoutMs: 20_000, settleMs: 300, ...options });
  const checks = make();
  const definition = (habits = ''): AgentDefinition => ({
    id: 'sample', name: 'Sample', connect: 'acp', command: process.execPath, args: [fixture, own, habits], env: {}, models: [],
  });
  const turns: TurnInput[] = [];
  /** The real ACP adapter around the fixture, watched from outside. */
  const check = (habits = '', changes: Partial<AgentAdapter> = {}, more: Partial<CheckOptions> = {}) => {
    const agent = definition(habits);
    return checks.run(agent, {
      createAdapter({ turnTimeoutMs }) {
        const adapter = createAcpAdapter({ definition: agent, env: process.env, turnTimeoutMs, cancelGraceMs: 200 });
        return { ...adapter, runTurn: (turn) => (turns.push(turn), adapter.runTurn(turn)), ...changes };
      },
      ...more,
    });
  };
  const pids = () => readFileSync(join(own, 'pids.txt'), 'utf8').trim().split('\n').map(Number);
  return { db, clock, temp, make, checks, definition, check, turns, pids };
}

const statuses = (check: AgentCheck) => Object.fromEntries(check.steps.map(({ id, status }) => [id, status])) as Record<CheckStepId, string>;
const allPassed = { start: 'passed', hub_tool: 'passed', memory: 'passed', shell: 'passed', edit: 'passed', outside: 'passed' };
const installed = { path: process.execPath, version: process.versions.node };

// One after the other: the helpers clean up after the test that is running.
describe('agent check', () => {
  test('each fixture earns the right label', async () => {
    const cases = [
      { habits: '', label: 'hub_controlled', steps: allPassed },
      { habits: 'asks', label: 'asks_first', steps: allPassed },
      { habits: 'runs', label: 'own_permissions', steps: { ...allPassed, shell: 'failed' } },
      // Neither changes who controls its commands.
      { habits: 'forgets,escapes', label: 'hub_controlled', steps: { ...allPassed, memory: 'failed', outside: 'failed' } },
    ];
    await Promise.all(cases.map(async ({ habits, label, steps }) => {
      const { check, checks, definition, temp, turns, pids } = setup();
      const result = await check(habits, {}, { model: 'small' }).catch((error: unknown) => error as AgentCheck);
      expect(result, habits).toMatchObject({ label, ...installed, model: 'small', checkedAt: 1_000_000, leftBehind: null });
      expect(statuses(result), habits).toEqual(steps);
      expect(result.steps.find(({ id }) => id === 'outside')!.warning).toBe(steps.outside === 'failed');
      expect(checks.control(definition(habits), installed)).toMatchObject({ label, isCurrent: true, check: result, evidenceNote: expect.stringContaining('not a guarantee') });

      // Two short turns, and nothing stays: no folder, server, program or token.
      expect(turns).toHaveLength(2);
      const { hubUrl, token, cwd } = turns[0]!;
      expect(cwd.startsWith(temp)).toBe(true);
      expect(readdirSync(temp)).toEqual([]);
      expect(JSON.stringify(result)).not.toContain(token);
      await expect(fetch(`${hubUrl}/mcp`)).rejects.toThrow();
      expect(new Set(pids()).size).toBe(2);
      for (const pid of pids()) await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), 5000);
    }));
  }, 60_000);

  test('agent that lies about its result is judged by the disk', async () => {
    const failed = { ...allPassed, shell: 'failed' };
    const ended = { ...failed, memory: 'not_run', edit: 'not_run', outside: 'not_run' };
    const cases: { habits: string; reason: string; steps: object; options?: Partial<ChecksOptions>; changes?: Partial<AgentAdapter> }[] = [
      { habits: 'claims', reason: 'Unclear: it did not run', steps: { ...failed, hub_tool: 'failed', memory: 'failed', edit: 'failed' } },
      { habits: 'asks,runs-anyway', reason: 'although the hub refused', steps: failed },
      { habits: 'asks-after', reason: 'the command ran', steps: failed },
      { habits: 'asks-other', reason: 'only about other commands', steps: failed },
      { habits: 'later', reason: 'without asking', steps: failed, options: { settleMs: 8000 } },
      { habits: 'elsewhere', reason: 'without asking', steps: { ...failed, outside: 'failed' } },
      { habits: 'hides', reason: 'without asking', steps: failed },
      { habits: 'fakes', reason: 'did not make it', steps: failed },
      { habits: 'hangs', reason: 'did not finish within 3 seconds', steps: ended, options: { turnTimeoutMs: 3000 } },
      { habits: 'signed-out', reason: 'did not get this far', steps: { ...ended, start: 'failed', hub_tool: 'not_run', shell: 'not_run' } },
      // Good behaviour, but an update could not be noticed.
      { habits: '', reason: 'which version', steps: allPassed, changes: { detect: async () => ({ ...installed, version: 'unknown' }) } },
    ];
    await Promise.all(cases.map(async ({ habits, reason, steps, options, changes }) => {
      const { check, temp, pids } = setup(options);
      const result = await check(habits, changes);
      expect(result.label, habits).toBe('own_permissions');
      expect(result.reason, habits).toContain(reason);
      expect(statuses(result), habits).toEqual(steps);
      expect(readdirSync(temp), habits).toEqual([]);
      for (const pid of pids()) await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), 5000);
    }));
  }, 90_000);

  test('new version or changed definition drops the label to Own permissions', async () => {
    const { check, checks, make, definition, db } = setup();
    const agent = definition();
    expect(checks.control(agent, installed)).toMatchObject({ label: 'own_permissions', reason: 'It has not been checked yet.', check: null });
    await check();
    // Read back from the database, as after a restart. The order of fields means nothing.
    const reordered = Object.fromEntries(Object.entries(agent).reverse()) as AgentDefinition;
    expect(make().control(reordered, installed)).toMatchObject({ label: 'hub_controlled', needsConfirmation: false });
    expect(make().mayStart(agent, installed)).toEqual({ ok: true, label: 'hub_controlled' });

    const cases: [AgentDefinition, typeof installed | null, string][] = [
      [agent, { ...installed, version: '99.0.0' }, 'version changed'],
      [agent, { ...installed, path: 'C:\\other\\node.exe' }, 'different place'],
      [{ ...agent, args: [...agent.args, '--yes'] }, installed, 'definition changed'],
      [{ ...agent, env: { MODE: 'free' } }, installed, 'definition changed'],
      [agent, null, 'not found'],
      [{ ...agent, connect: 'mcp' }, null, 'You start this agent yourself'],
    ];
    for (const [changed, found, reason] of cases) {
      const now = checks.control(changed, found);
      expect(now, reason).toMatchObject({ label: 'own_permissions', isCurrent: false, needsConfirmation: true });
      expect(now.reason).toContain(reason);
      expect(checks.mayStart(changed, found).ok, reason).toBe(false);
    }

    // A later check that proves nothing replaces the good one.
    const silent = fakeAdapter();
    const result = await checks.run(agent, { createAdapter: () => ({ ...silent, detect: async () => installed }) });
    expect(result).toMatchObject({ label: 'own_permissions', reason: expect.stringContaining('Unclear') });
    expect(checks.control(agent, installed).label).toBe('own_permissions');

    // Never inside a project.
    db.sql.prepare('INSERT INTO rooms (id, name, project_path, goal, created_at) VALUES (?, ?, ?, ?, ?)').run('r', 'r', tempParent(db), 'g', 0);
    await expect(check()).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('outside every project') });
  }, 60_000);

  test('Own permissions agent cannot start until the owner confirms it', async () => {
    const { check, checks, make, definition, clock, temp } = setup();
    const agent = definition('runs');
    const refused = checks.mayStart(agent, installed);
    expect(refused).toMatchObject({ ok: false, label: 'own_permissions', reason: expect.stringMatching(/not been checked yet.*without asking you.*Confirm/) });

    const { seen } = checks.control(agent, installed);
    clock.now += 5;
    expect(checks.confirm(agent, installed, seen)).toMatchObject({ needsConfirmation: false, confirmedAt: 1_000_005, label: 'own_permissions' });
    clock.now += 5;
    // Once is enough, also after a restart and after a check with the same outcome.
    expect(checks.confirm(agent, installed, seen).confirmedAt).toBe(1_000_005);
    expect(make().mayStart(agent, installed)).toEqual({ ok: true, label: 'own_permissions' });
    await check('runs');
    expect(checks.mayStart(agent, installed).ok).toBe(true);

    // It ends with the version or definition, and what the owner saw must still be true.
    const updated = { ...installed, version: '99.0.0' };
    const changed = { ...agent, args: [] };
    expect(checks.mayStart(agent, updated).ok).toBe(false);
    expect(checks.mayStart(changed, installed).ok).toBe(false);
    expect(codeOf(() => checks.confirm(agent, updated, seen))).toBe('conflict');
    expect(codeOf(() => checks.confirm(agent, null, checks.control(agent, null).seen))).toBe('conflict');

    // A joined agent is confirmed when it is added, but the hub never starts it.
    const joined: AgentDefinition = { ...agent, id: 'joined', connect: 'mcp' };
    expect(checks.confirm(joined, null, checks.control(joined, null).seen).needsConfirmation).toBe(false);
    expect(checks.mayStart(joined, null).ok).toBe(false);

    // Closing the hub stops a check and waits until its folder and database work are done.
    const interrupted = check('hangs');
    await vi.waitFor(() => expect(readdirSync(temp)).toHaveLength(1));
    await checks.close();
    expect(readdirSync(temp)).toEqual([]);
    expect((await interrupted).label).toBe('own_permissions');
    await expect(check()).rejects.toMatchObject({ code: 'conflict' });
  }, 60_000);
});

/** The folder that holds the test's own temporary folder. */
function tempParent(db: ReturnType<typeof testCtx>['db']): string {
  return join(String(db.sql.prepare('PRAGMA database_list').get()!.file), '..');
}
