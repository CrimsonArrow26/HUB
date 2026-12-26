import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, test } from 'vitest';
import { createMessages } from '../src/server/messages.ts';
import { createRooms } from '../src/server/rooms.ts';
import { createTasks } from '../src/server/tasks.ts';
import type { Message, Role, TaskStatus } from '../src/shared/types.ts';
import { codeOf, tempDir, tempProject, testCtx } from './helpers.ts';

const TEN_MINUTES = 10 * 60 * 1000;
const work = { commit: 'abc123', summary: 'Added the cart' };

function setup(dir = tempDir()) {
  let ids = 0;
  // Ids in order, so the agent added first wins when nothing else decides.
  const ctx = { ...testCtx(dir), newId: () => `id-${String(++ids).padStart(4, '0')}` };
  const rooms = createRooms(ctx);
  const messages = createMessages(ctx);
  const tasks = createTasks(ctx);
  const room = rooms.create({ name: 'Shop', projectPath: tempProject(dir), goal: 'Add a cart' }).id;
  const addAgent = (name: string, roles: Role | Role[], roomId = room) => {
    const { id } = rooms.addAgent({ roomId, name, platform: 'fake', roles: [roles].flat(), mode: 'hub', level: 'strong' });
    tasks.route(roomId);
    return id;
  };
  const [planner, builder, reviewer, tester] = [
    addAgent('pat', 'planner'), addAgent('bo', 'builder'), addAgent('rae', 'reviewer'), addAgent('tia', 'tester'),
  ];
  const create = (title = 'Cart', dependsOn?: string[]) =>
    tasks.create({ roomId: room, title, detail: 'Details', createdBy: 'user', dependsOn }).id;

  /** Claims a task for this agent, whoever the hub picked. */
  function take(agentId: string, id: string): number {
    if (tasks.get(id).assignedTo !== agentId) tasks.assign(id, agentId);
    return tasks.claim(agentId, id).lease;
  }

  /** Takes a task from `open` to the given status, leaving it unclaimed. */
  function advance(id: string, to: 'ready' | 'review' | 'testing' | 'done'): void {
    if (tasks.get(id).status === 'open') tasks.submitPlan(planner, id, take(planner, id), 'The plan');
    if (to === 'ready') return;
    tasks.submit(builder, id, take(builder, id), work);
    if (to === 'review') return;
    tasks.finishCheck(reviewer, id, take(reviewer, id), 'pass', '');
    if (to === 'testing') return;
    tasks.finishCheck(tester, id, take(tester, id), 'pass', '');
  }

  /** Creates a task that has its plan, so its first claim here gets lease 2. */
  function createReady(title?: string, dependsOn?: string[]): string {
    const id = create(title, dependsOn);
    advance(id, 'ready');
    return id;
  }

  /** Reads and acknowledges an agent's messages. */
  function takeInbox(agentId: string) {
    const inbox = messages.pending(agentId);
    messages.ack(agentId, inbox.at(-1)?.id ?? 0);
    return inbox;
  }
  function clearInboxes(): void {
    for (const agent of rooms.agents(room)) takeInbox(agent.id);
  }
  const taskEvents = () => ctx.events.after(room, 0, 1000).filter((event) => event.type === 'task.updated');
  return {
    ctx, rooms, messages, tasks, room, addAgent, planner, builder, reviewer, tester, create, createReady, advance, take, takeInbox,
    clearInboxes, taskEvents,
  };
}

test('task goes from open to done', () => {
  const { ctx, tasks, room, planner, builder, reviewer, tester, create, taskEvents } = setup();
  const id = create();
  expect(tasks.get(id)).toMatchObject({
    roomId: room, title: 'Cart', detail: 'Details', status: 'open', dependsOn: [], lease: 0,
    holderId: null, plan: null, plannerId: null, builderId: null, createdBy: 'user',
  });

  expect(tasks.claim(planner, id)).toEqual({ lease: 1 });
  expect(tasks.get(id)).toMatchObject({
    status: 'planning', holderId: planner, plannerId: null, leaseExpiresAt: ctx.clock.now + TEN_MINUTES,
  });
  expect(tasks.submitPlan(planner, id, 1, 'First the total')).toMatchObject({
    status: 'ready', holderId: null, leaseExpiresAt: null, plan: 'First the total', plannerId: planner,
  });
  expect(tasks.claim(builder, id)).toEqual({ lease: 2 });
  expect(tasks.get(id)).toMatchObject({
    status: 'in_progress', holderId: builder, builderId: builder, leaseExpiresAt: ctx.clock.now + TEN_MINUTES,
  });
  expect(tasks.submit(builder, id, 2, work)).toMatchObject({
    status: 'review', holderId: null, leaseExpiresAt: null, builderId: builder, ...work,
  });
  expect(tasks.claim(reviewer, id)).toEqual({ lease: 3 });
  expect(tasks.get(id)).toMatchObject({ status: 'review', holderId: reviewer, builderId: builder });
  expect(tasks.finishCheck(reviewer, id, 3, 'pass', 'Looks right')).toMatchObject({
    status: 'testing', holderId: null, notes: 'Looks right',
  });
  expect(tasks.claim(tester, id)).toEqual({ lease: 4 });
  expect(tasks.finishCheck(tester, id, 4, 'pass', '')).toMatchObject({
    status: 'done', holderId: null, notes: null, plan: 'First the total',
  });

  expect(tasks.list(room)).toEqual([tasks.get(id)]);
  expect(taskEvents().map((event) => (event.data.task as { status: string }).status)).toEqual([
    // Each stage begins, gets its agent and is claimed.
    'open', 'open', 'planning', 'ready', 'ready', 'in_progress', 'review', 'review', 'review', 'testing', 'testing', 'testing', 'done',
  ]);
  expect(taskEvents().at(-1)?.data.task).toEqual(tasks.get(id));
});

/** Each thread opens its own connection, and both reach every claim at the same moment. */
const claimInThread = `
  const { parentPort, workerData } = require('node:worker_threads');
  const { src, path, agentId, taskIds, at, barrier } = workerData;
  (async () => {
    const { openDb } = await import(src + 'db.ts');
    const { createEvents } = await import(src + 'events.ts');
    const { createTasks } = await import(src + 'tasks.ts');
    const db = openDb(path);
    let time = at;
    const now = () => time;
    const tasks = createTasks({ db, events: createEvents(db, now), now, newId: () => crypto.randomUUID() });
    const results = taskIds.map((taskId, i) => {
      // An agent holds one task at a time, so its last lease must have run out.
      time = at + i * ${TEN_MINUTES};
      Atomics.add(barrier, 0, 1);
      while (Atomics.load(barrier, 0) < 2 * (i + 1));
      try {
        return tasks.claim(agentId, taskId).lease;
      } catch (error) {
        return error.code;
      }
    });
    db.close();
    parentPort.postMessage(results);
  })();
`;

test('one task claimed twice at the same moment: exactly one claim wins', async () => {
  const dir = tempDir();
  const { ctx, tasks, builder, createReady } = setup(dir);
  const taskIds = Array.from({ length: 20 }, () => createReady());
  const barrier = new Int32Array(new SharedArrayBuffer(4));
  const src = new URL('../src/server/', import.meta.url).href;
  // Only the assigned agent can claim, so the race is between two calls by that agent.
  const threads = [1, 2].map(
    () =>
      new Worker(claimInThread, {
        eval: true,
        workerData: { src, path: join(dir, 'hub.db'), agentId: builder, taskIds, at: ctx.clock.now, barrier },
      }),
  );
  try {
    const results = await Promise.all(
      threads.map(
        (thread) =>
          new Promise<unknown[]>((resolve, reject) => {
            thread.once('message', resolve);
            thread.once('error', reject);
          }),
      ),
    );
    taskIds.forEach((id, i) => {
      const outcomes = results.map((result) => result[i]);
      expect(outcomes).toContain(2);
      expect(outcomes).toContain('conflict');
      expect(tasks.get(id)).toMatchObject({ lease: 2, holderId: builder });
    });
  } finally {
    await Promise.all(threads.map((thread) => thread.terminate()));
  }
});

test('stale lease is rejected', () => {
  const { ctx, tasks, addAgent, builder, createReady } = setup();
  const rival = addAgent('ben', 'builder');
  const id = createReady();
  const first = tasks.claim(builder, id).lease;
  ctx.clock.now += TEN_MINUTES;
  expect(codeOf(() => tasks.submit(builder, id, first, work))).toBe('stale_lease');

  expect(tasks.claim(rival, id)).toEqual({ lease: 3 });
  expect(codeOf(() => tasks.submit(builder, id, first, work))).toBe('stale_lease');
  expect(codeOf(() => tasks.submit(builder, id, 3, work))).toBe('stale_lease');
  expect(codeOf(() => tasks.submit(rival, id, first, work))).toBe('stale_lease');
  expect(tasks.submit(rival, id, 3, work)).toMatchObject({ status: 'review', builderId: rival });
  expect(codeOf(() => tasks.submit(rival, id, 3, work))).toBe('stale_lease');
});

test('old lease stays stale when the same agent claims again', () => {
  const { ctx, tasks, builder, createReady } = setup();
  const id = createReady();
  tasks.claim(builder, id);
  ctx.clock.now += TEN_MINUTES;
  expect(tasks.claim(builder, id)).toEqual({ lease: 3 });
  expect(codeOf(() => tasks.block(builder, id, 2, 'stuck'))).toBe('stale_lease');
  expect(tasks.get(id).status).toBe('in_progress');
});

/** A room for each state, because every call gets slower with the number of tasks in the room. */
test.each(Array.from({ length: 10 }, (_, n) => n))('every transition missing from the table is refused, state %i', (n) => {
  const { ctx, tasks, planner, builder, reviewer, tester, create, advance } = setup();
  const agents = { planner, builder, reviewer, tester };
  type AgentName = keyof typeof agents;
  type Action = 'claim' | 'plan' | 'submit' | 'pass' | 'changes' | 'return' | 'block' | 'reopen';

  const run: Record<Action, (agentId: string, id: string, lease: number) => unknown> = {
    claim: (agentId, id) => tasks.claim(agentId, id),
    plan: (agentId, id, lease) => tasks.submitPlan(agentId, id, lease, 'A plan'),
    submit: (agentId, id, lease) => tasks.submit(agentId, id, lease, work),
    pass: (agentId, id, lease) => tasks.finishCheck(agentId, id, lease, 'pass', ''),
    changes: (agentId, id, lease) => tasks.finishCheck(agentId, id, lease, 'changes', 'Fix it'),
    return: (agentId, id, lease) => tasks.returnToPlanner(agentId, id, lease, 'Wrong plan'),
    block: (agentId, id, lease) => tasks.block(agentId, id, lease, 'Stuck'),
    reopen: (_agentId, id) => tasks.reopen(id),
  };
  const claimAfter = (id: string, status: 'ready' | 'review' | 'testing', agentId: string) => {
    advance(id, status);
    tasks.claim(agentId, id);
  };
  /** Which agent may take each action, and the status it leads to. The owner reopens, so any agent stands in. */
  const states: Array<{
    status: TaskStatus;
    prepare(id: string): void;
    allowed: Partial<Record<Action, [AgentName | 'owner', TaskStatus]>>;
  }> = [
    { status: 'open', prepare: () => {}, allowed: { claim: ['planner', 'planning'] } },
    {
      status: 'planning',
      prepare: (id) => void tasks.claim(planner, id),
      allowed: { plan: ['planner', 'ready'], block: ['planner', 'blocked'] },
    },
    { status: 'ready', prepare: (id) => advance(id, 'ready'), allowed: { claim: ['builder', 'in_progress'] } },
    {
      status: 'in_progress',
      prepare: (id) => claimAfter(id, 'ready', builder),
      allowed: { submit: ['builder', 'review'], return: ['builder', 'open'], block: ['builder', 'blocked'] },
    },
    { status: 'review', prepare: (id) => advance(id, 'review'), allowed: { claim: ['reviewer', 'review'] } },
    {
      status: 'review',
      prepare: (id) => claimAfter(id, 'review', reviewer),
      allowed: {
        pass: ['reviewer', 'testing'], changes: ['reviewer', 'ready'], return: ['reviewer', 'open'], block: ['reviewer', 'blocked'],
      },
    },
    { status: 'testing', prepare: (id) => advance(id, 'testing'), allowed: { claim: ['tester', 'testing'] } },
    {
      status: 'testing',
      prepare: (id) => claimAfter(id, 'testing', tester),
      allowed: {
        pass: ['tester', 'done'], changes: ['tester', 'ready'], return: ['tester', 'open'], block: ['tester', 'blocked'],
      },
    },
    { status: 'done', prepare: (id) => advance(id, 'done'), allowed: {} },
    {
      status: 'blocked',
      prepare: (id) => void tasks.block(planner, id, tasks.claim(planner, id).lease, 'Stuck'),
      allowed: { reopen: ['owner', 'open'] },
    },
  ];
  const lastEvent = () => ctx.db.sql.prepare('SELECT max(seq) AS seq FROM events').get()?.seq;

  expect(states).toHaveLength(10);
  for (const { status, prepare, allowed } of [states[n]!]) {
    for (const action of Object.keys(run) as Action[]) {
      for (const agent of Object.keys(agents) as AgentName[]) {
        // An agent holds one task at a time, so let the last round's lease run out.
        ctx.clock.now += TEN_MINUTES;
        const id = create();
        prepare(id);
        const before = tasks.get(id);
        const eventBefore = lastEvent();
        const attempt = () => run[action](agents[agent], id, before.lease);
        const label = `${agent}: ${action} on ${before.holderId ? 'claimed' : 'unclaimed'} ${status}`;
        expect(before.status, label).toBe(status);
        const [who, next] = allowed[action] ?? [];
        if (who === agent || who === 'owner') {
          attempt();
          expect(tasks.get(id).status, label).toBe(next);
        } else {
          expect(['conflict', 'forbidden', 'stale_lease'], label).toContain(codeOf(attempt));
          expect(tasks.get(id), label).toEqual(before);
          expect(lastEvent(), label).toBe(eventBefore);
        }
      }
    }
  }
});

test('claiming needs the matching role, and the builder cannot check the work', () => {
  const { tasks, addAgent, planner, builder, reviewer, create, advance, take } = setup();
  const id = create();
  expect(() => tasks.claim(reviewer, id)).toThrow(/needs a planner.*you are a reviewer/);
  expect(codeOf(() => tasks.claim(builder, id))).toBe('forbidden');
  advance(id, 'ready');
  expect(codeOf(() => tasks.claim(planner, id))).toBe('forbidden');

  const all = addAgent('max', ['planner', 'builder', 'reviewer', 'tester']);
  const own = create('Own');
  tasks.submitPlan(all, own, take(all, own), 'Mine');
  tasks.submit(all, own, take(all, own), work);
  expect(() => tasks.claim(all, own)).toThrow(/own work/);
  expect(() => tasks.assign(own, all)).toThrow(/own work/);
  tasks.finishCheck(reviewer, own, take(reviewer, own), 'pass', '');
  expect(() => tasks.claim(all, own)).toThrow(/own work/);

  const checked = create('Checked');
  tasks.submitPlan(all, checked, take(all, checked), 'Mine');
  advance(checked, 'review');
  expect(tasks.finishCheck(all, checked, take(all, checked), 'pass', '').status).toBe('testing');
  expect(tasks.finishCheck(all, checked, take(all, checked), 'pass', '').status).toBe('done');
});

test('task in another room cannot be claimed or changed', () => {
  const { rooms, tasks, addAgent, builder, createReady } = setup();
  const other = rooms.create({ name: 'Other', projectPath: 'C:\\other', goal: '' }).id;
  const outsider = addAgent('bo', 'builder', other);
  const id = createReady();
  expect(codeOf(() => tasks.claim(outsider, id))).toBe('not_found');
  const { lease } = tasks.claim(builder, id);
  expect(codeOf(() => tasks.submit(outsider, id, lease, work))).toBe('not_found');
  expect(codeOf(() => tasks.claim(builder, 'missing'))).toBe('not_found');
  expect(codeOf(() => tasks.create({ roomId: other, title: 'x', detail: 'x', createdBy: builder }))).toBe('forbidden');
});

test('paused room refuses new claims but lets current work finish', () => {
  const { rooms, tasks, room, builder, createReady } = setup();
  const [started, waiting] = [createReady(), createReady()];
  const { lease } = tasks.claim(builder, started);
  rooms.setPaused(room, 'Turn limit reached');
  expect(() => tasks.claim(builder, waiting)).toThrow(/paused.*Turn limit reached/);
  expect(tasks.submit(builder, started, lease, work).status).toBe('review');
  rooms.setPaused(room, null);
  expect(tasks.claim(builder, waiting)).toEqual({ lease: 2 });
});

test('lease can be renewed until it runs out', () => {
  const { ctx, tasks, addAgent, builder, createReady } = setup();
  const rival = addAgent('ben', 'builder');
  const [mine, theirs] = [createReady(), createReady()];
  tasks.claim(builder, mine);
  tasks.claim(rival, theirs);
  ctx.clock.now += TEN_MINUTES - 1;
  tasks.renew(builder);
  expect(tasks.get(mine).leaseExpiresAt).toBe(ctx.clock.now + TEN_MINUTES);
  ctx.clock.now += 1;
  tasks.renew(rival);
  expect(codeOf(() => tasks.submit(rival, theirs, 2, work))).toBe('stale_lease');
  expect(tasks.submit(builder, mine, 2, work).status).toBe('review');
});

test('expired leases free their tasks once and wake whoever is picked next', () => {
  const {
    ctx, tasks, addAgent, planner, builder, reviewer, tester, create, createReady, advance, take, takeInbox, clearInboxes, taskEvents,
  } = setup();
  const [planning, building, reviewing] = [create('Planning'), createReady('Building'), createReady('Reviewing')];
  const live = createReady('Live');
  advance(reviewing, 'review');
  tasks.claim(planner, planning);
  tasks.claim(builder, building);
  tasks.claim(reviewer, reviewing);
  ctx.clock.now += TEN_MINUTES;
  const other = addAgent('ben', 'builder');
  take(other, live);
  clearInboxes();
  const eventsBefore = taskEvents().length;

  expect(tasks.expire()).toEqual([planning, building, reviewing]);
  expect(tasks.get(planning)).toMatchObject({ status: 'open', holderId: null, leaseExpiresAt: null, lease: 1 });
  expect(tasks.get(building)).toMatchObject({ status: 'ready', holderId: null, leaseExpiresAt: null, lease: 2 });
  expect(tasks.get(reviewing)).toMatchObject({ status: 'review', holderId: null, leaseExpiresAt: null, lease: 3 });
  expect(tasks.get(live).status).toBe('in_progress');
  // Freed, then assigned.
  expect(taskEvents()).toHaveLength(eventsBefore + 6);
  expect(takeInbox(planner)).toMatchObject([{ taskId: planning, from: 'hub', direct: true }]);
  // The one that let its lease run out comes last, even if the other is busy. That one hears of it when it is free.
  expect(tasks.get(building)).toMatchObject({ assignedTo: other, offeredAt: null });
  expect([...takeInbox(builder), ...takeInbox(other)]).toEqual([]);
  expect(takeInbox(reviewer)).toMatchObject([{ taskId: reviewing, from: 'hub', direct: true }]);
  expect(takeInbox(tester)).toEqual([]);

  expect(tasks.expire()).toEqual([]);
  expect(taskEvents()).toHaveLength(eventsBefore + 6);
  expect(tasks.claim(reviewer, reviewing)).toEqual({ lease: 4 });
  tasks.submit(other, live, tasks.get(live).lease, work);
  expect(takeInbox(other)).toMatchObject([{ taskId: building, from: 'hub', direct: true }]);
});

test('expired review can be claimed before expire() runs', () => {
  const { ctx, tasks, addAgent, reviewer, create, advance } = setup();
  const second = addAgent('ray', 'reviewer');
  const id = create();
  advance(id, 'review');
  tasks.claim(reviewer, id);
  expect(() => tasks.claim(second, id)).toThrow(/rae/);
  ctx.clock.now += TEN_MINUTES;
  expect(tasks.claim(second, id)).toEqual({ lease: 4 });
  expect(tasks.expire()).toEqual([]);
});

test('task with unfinished dependency can be planned but not built', () => {
  const { tasks, planner, builder, create, createReady, advance, takeInbox, clearInboxes } = setup();
  const [api, page] = [createReady('API'), createReady('Page')];
  clearInboxes();
  const checkout = create('Checkout', [api, page, api]);
  expect(tasks.get(checkout).dependsOn).toEqual([api, page]);
  expect(takeInbox(planner)).toMatchObject([{ taskId: checkout }]);
  advance(checkout, 'ready');
  expect(takeInbox(builder)).toEqual([]);
  expect(tasks.claimable(builder).map((task) => task.id)).toEqual([api, page]);
  expect(() => tasks.claim(builder, checkout)).toThrow(/API.*Page/);

  advance(api, 'done');
  expect(takeInbox(builder)).toEqual([]);
  expect(codeOf(() => tasks.claim(builder, checkout))).toBe('conflict');
  advance(page, 'done');
  expect(takeInbox(builder)).toMatchObject([{ taskId: checkout, from: 'hub', direct: true }]);
  expect(tasks.claim(builder, checkout)).toEqual({ lease: 2 });
});

test('dependency that is missing or in another room is refused', () => {
  const { rooms, tasks, room, create } = setup();
  const other = rooms.create({ name: 'Other', projectPath: 'C:\\other', goal: '' }).id;
  const elsewhere = tasks.create({ roomId: other, title: 'Elsewhere', detail: 'x', createdBy: 'user' }).id;
  const here = create('Here');
  for (const dependency of ['missing', elsewhere]) {
    expect(codeOf(() => create('Bad', [here, dependency]))).toBe('not_found');
  }
  expect(tasks.list(room).map((task) => task.title)).toEqual(['Here']);
});

test('requested changes make the task ready again and message only the builder', () => {
  const { tasks, addAgent, builder, reviewer, tester, create, advance, takeInbox, clearInboxes } = setup();
  const otherBuilder = addAgent('ben', 'builder');
  const id = create();
  const requestChanges = (checker: string) => {
    const { lease } = tasks.claim(checker, id);
    clearInboxes();
    expect(codeOf(() => tasks.finishCheck(checker, id, lease, 'changes', ' '))).toBe('invalid');
    expect(tasks.finishCheck(checker, id, lease, 'changes', 'Total is wrong')).toMatchObject({
      status: 'ready', holderId: null, notes: 'Total is wrong', builderId: builder, plan: 'The plan',
    });
    const inbox = takeInbox(builder);
    expect(inbox).toMatchObject([{ from: 'hub', direct: true, taskId: id }]);
    expect(inbox[0]?.text).toContain('Total is wrong');
    expect(takeInbox(otherBuilder)).toEqual([]);
  };
  advance(id, 'review');
  requestChanges(reviewer);
  advance(id, 'testing');
  requestChanges(tester);
});

test('returning a task sends the reason to the planner who is picked', () => {
  const { ctx, tasks, addAgent, planner, builder, reviewer, create, advance, takeInbox, clearInboxes } = setup();
  const otherPlanner = addAgent('pam', 'planner');
  const id = create();
  advance(id, 'review');
  const review = tasks.claim(reviewer, id).lease;
  clearInboxes();
  expect(codeOf(() => tasks.returnToPlanner(reviewer, id, review, ' '))).toBe('invalid');
  expect(tasks.returnToPlanner(reviewer, id, review, 'Misses refunds')).toMatchObject({
    status: 'open', holderId: null, plan: 'The plan', plannerId: planner, notes: 'Misses refunds',
  });
  // Longest without a task.
  const inbox = takeInbox(otherPlanner);
  expect(inbox).toMatchObject([{ from: 'hub', direct: true, taskId: id }]);
  expect(inbox[0]?.text).toContain('Misses refunds');
  expect(takeInbox(planner)).toEqual([]);

  ctx.clock.now += 1;
  const { lease } = tasks.claim(otherPlanner, id);
  expect(tasks.get(id)).toMatchObject({ plan: 'The plan', plannerId: planner, notes: 'Misses refunds' });
  expect(tasks.submitPlan(otherPlanner, id, lease, 'With refunds')).toMatchObject({
    status: 'ready', plan: 'With refunds', plannerId: otherPlanner, notes: null,
  });
  tasks.returnToPlanner(builder, id, tasks.claim(builder, id).lease, 'Still unclear');
  expect(takeInbox(planner).at(-1)?.text).toContain('Still unclear');
});

test('each step wakes the one agent who was picked for the next one, once', () => {
  const { messages, tasks, addAgent, planner, builder, reviewer, tester, create, clearInboxes } = setup();
  const secondReviewer = addAgent('ray', 'reviewer');
  const agents = { planner, builder, reviewer, secondReviewer, tester };
  const woken = () => {
    const names = Object.entries(agents).flatMap(([name, id]) =>
      messages.pending(id).filter((message) => message.direct).map(() => name),
    );
    clearInboxes();
    return names;
  };
  const id = create();
  expect(woken()).toEqual(['planner']);
  tasks.claim(planner, id);
  expect(woken()).toEqual([]);
  tasks.submitPlan(planner, id, 1, 'The plan');
  expect(messages.pending(builder)[0]?.text).toMatch(/plan is on the task/);
  expect(woken()).toEqual(['builder']);
  tasks.claim(builder, id);
  expect(woken()).toEqual([]);
  tasks.submit(builder, id, 2, work);
  expect(woken()).toEqual(['reviewer']);
  tasks.finishCheck(reviewer, id, tasks.claim(reviewer, id).lease, 'pass', '');
  expect(woken()).toEqual(['tester']);
  tasks.block(tester, id, tasks.claim(tester, id).lease, 'No browser');
  expect(woken()).toEqual([]);
  tasks.reopen(id);
  expect(woken()).toEqual(['builder']);
});

test('blocking tells you why, and reopening clears the reason', () => {
  const { ctx, tasks, room, planner, builder, create, createReady } = setup();
  const id = createReady();
  const { lease } = tasks.claim(builder, id);
  expect(codeOf(() => tasks.block(builder, id, lease, ''))).toBe('invalid');
  expect(tasks.block(builder, id, lease, 'Need an API key')).toMatchObject({
    status: 'blocked', blockedReason: 'Need an API key', holderId: null,
  });
  const told = ctx.events.after(room, 0, 1000).filter((event) => event.type === 'message.created').at(-1);
  expect(told?.data.message).toMatchObject({
    from: 'hub', to: 'user', taskId: id, text: expect.stringContaining('Need an API key'),
  });
  expect(tasks.reopen(id)).toMatchObject({ status: 'ready', blockedReason: null });
  expect(tasks.claim(builder, id)).toEqual({ lease: 3 });

  const unplanned = create();
  tasks.block(planner, unplanned, tasks.claim(planner, unplanned).lease, 'What is a cart?');
  expect(tasks.reopen(unplanned)).toMatchObject({ status: 'open', blockedReason: null });
});

test('status change resets the no-progress count', () => {
  const { rooms, messages, tasks, room, planner, builder, reviewer, create } = setup();
  const chat = () => messages.send({ roomId: room, from: builder, to: reviewer, text: 'hi' });
  const count = () => rooms.get(room).messagesWithoutProgress;
  chat();
  const id = create();
  expect(count()).toBe(1);
  tasks.claim(planner, id);
  expect(count()).toBe(0);
  chat();
  tasks.submitPlan(planner, id, 1, 'The plan');
  expect(count()).toBe(0);
  tasks.claim(builder, id);
  chat();
  tasks.submit(builder, id, 2, work);
  expect(count()).toBe(0);
  chat();
  tasks.claim(reviewer, id);
  expect(count()).toBe(1);
});

test('task text is checked, and the longest allowed notes still reach the builder', () => {
  const { tasks, room, planner, builder, reviewer, create, advance, takeInbox, clearInboxes } = setup();
  const task = { roomId: room, title: 'Cart', detail: 'x', createdBy: 'user' };
  for (const title of [' ', 'two\nlines', 'x'.repeat(201)]) {
    expect(codeOf(() => tasks.create({ ...task, title })), title).toBe('invalid');
  }
  expect(codeOf(() => tasks.create({ ...task, detail: '' }))).toBe('invalid');

  const id = create('é'.repeat(200));
  const longest = 'x'.repeat(16 * 1024);
  const planning = tasks.claim(planner, id).lease;
  for (const plan of [' ', `${longest}x`]) {
    expect(codeOf(() => tasks.submitPlan(planner, id, planning, plan))).toBe('invalid');
  }
  expect(tasks.submitPlan(planner, id, planning, longest).plan).toBe(longest);
  advance(id, 'review');
  const { lease } = tasks.claim(reviewer, id);
  clearInboxes();
  expect(codeOf(() => tasks.finishCheck(reviewer, id, lease, 'changes', `${longest}x`))).toBe('invalid');
  tasks.finishCheck(reviewer, id, lease, 'changes', longest);
  expect(takeInbox(builder)[0]?.text).toContain(longest);
});

test('failure part way through a step undoes all of it', () => {
  const { ctx, tasks, builder, createReady } = setup();
  const id = createReady();
  const { lease } = tasks.claim(builder, id);
  const before = tasks.get(id);
  ctx.db.sql.exec("CREATE TRIGGER fail BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'disk trouble'); END");
  expect(() => tasks.submit(builder, id, lease, work)).toThrow('disk trouble');
  expect(tasks.get(id)).toEqual(before);
});

test('agent holding a task cannot claim another', () => {
  const { ctx, tasks, planner, builder, reviewer, create, createReady, advance } = setup();
  const [reviewed, first, second] = [createReady('Reviewed'), createReady('First'), createReady('Second')];
  advance(reviewed, 'review');
  const { lease } = tasks.claim(builder, first);
  expect(tasks.held(builder)?.id).toBe(first);
  expect(codeOf(() => tasks.claim(builder, second))).toBe('conflict');
  expect(() => tasks.claim(builder, second)).toThrow(/First/);

  tasks.claim(reviewer, reviewed);
  tasks.submit(builder, first, lease, work);
  expect(tasks.held(builder)).toBeUndefined();
  expect(() => tasks.claim(reviewer, first)).toThrow(/Reviewed/);
  tasks.claim(planner, create('Unplanned'));
  expect(() => tasks.claim(planner, create('Also unplanned'))).toThrow(/Unplanned/);

  tasks.claim(builder, second);
  ctx.clock.now += TEN_MINUTES;
  expect(tasks.held(builder)).toBeUndefined();
  expect(tasks.claim(builder, createReady('Third'))).toEqual({ lease: 2 });
});

test('stage nobody can take is reported to the owner once', () => {
  const ctx = testCtx();
  const rooms = createRooms(ctx);
  const messages = createMessages(ctx);
  const tasks = createTasks(ctx);
  const room = rooms.create({ name: 'Shop', projectPath: tempProject(), goal: '' }).id;
  const add = (name: string, ...roles: Role[]) =>
    rooms.addAgent({ roomId: room, name, platform: 'fake', roles, mode: 'hub', level: 'strong' }).id;
  const told = () =>
    ctx.events.after(room, 0, 1000).flatMap(({ type, data }) => {
      const message = data.message as Message | undefined;
      return type === 'message.created' && message?.to === 'user' ? [message] : [];
    });
  const inbox = (agentId: string) => messages.pending(agentId).map((message) => message.taskId);

  const id = tasks.create({ roomId: room, title: 'Cart', detail: 'x', createdBy: 'user' }).id;
  expect(told()).toMatchObject([{ from: 'hub', taskId: id, text: expect.stringMatching(/Cart.*Add a planner/) }]);

  const maker = add('max', 'planner', 'builder', 'reviewer');
  tasks.route(room);
  expect(tasks.claimable(maker).map((task) => task.id)).toEqual([id]);
  expect(inbox(maker)).toEqual([id]);
  tasks.submitPlan(maker, id, tasks.claim(maker, id).lease, 'The plan');
  expect(told()).toHaveLength(1);
  tasks.submit(maker, id, tasks.claim(maker, id).lease, work);
  expect(told().slice(1)).toMatchObject([{ taskId: id, text: expect.stringMatching(/Cart.*Add another reviewer/) }]);
  expect(tasks.claimable(maker)).toEqual([]);
  tasks.expire();
  expect(told()).toHaveLength(2);

  const tester = add('tia', 'tester');
  tasks.route(room);
  expect(inbox(tester)).toEqual([]);
  const reviewer = add('rae', 'reviewer');
  tasks.route(room);
  expect(inbox(reviewer)).toEqual([id]);

  tasks.claim(reviewer, id);
  const second = add('ray', 'reviewer');
  ctx.clock.now += TEN_MINUTES;
  tasks.route(room);
  expect(tasks.claimable(second)).toEqual([]);
  expect(inbox(second)).toEqual([]);
  tasks.expire();
  expect(tasks.claimable(second).map((task) => task.id)).toEqual([id]);
  expect(inbox(second)).toEqual([id]);
  expect(told()).toHaveLength(2);
});
