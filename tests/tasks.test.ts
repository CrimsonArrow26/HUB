import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, test } from 'vitest';
import { createMessages } from '../src/server/messages.ts';
import { createRooms } from '../src/server/rooms.ts';
import { createTasks } from '../src/server/tasks.ts';
import type { Role, TaskStatus } from '../src/shared/types.ts';
import { codeOf, tempDir, testCtx } from './helpers.ts';

const TEN_MINUTES = 10 * 60 * 1000;
const work = { commit: 'abc123', summary: 'Added the cart' };

function setup(dir = tempDir()) {
  const ctx = testCtx(dir);
  const rooms = createRooms(ctx);
  const messages = createMessages(ctx);
  const tasks = createTasks(ctx);
  const room = rooms.create({ name: 'Shop', projectPath: 'C:\\shop', goal: 'Add a cart' }).id;
  const addAgent = (name: string, role: Role, roomId = room) =>
    rooms.addAgent({ roomId, name, platform: 'fake', role, mode: 'hub' }).id;
  const [builder, reviewer, tester] = [addAgent('bo', 'builder'), addAgent('rae', 'reviewer'), addAgent('tia', 'tester')];
  const create = (title = 'Cart', dependsOn?: string[]) =>
    tasks.create({ roomId: room, title, detail: 'Details', createdBy: 'user', dependsOn }).id;

  /** Takes a task from `open` to the given status, leaving it unclaimed. */
  function advance(id: string, to: 'review' | 'testing' | 'done'): void {
    tasks.submit(builder, id, tasks.claim(builder, id).lease, work);
    if (to === 'review') return;
    tasks.finishCheck(reviewer, id, tasks.claim(reviewer, id).lease, 'pass', '');
    if (to === 'testing') return;
    tasks.finishCheck(tester, id, tasks.claim(tester, id).lease, 'pass', '');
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
    ctx, rooms, messages, tasks, room, addAgent, builder, reviewer, tester, create, advance, takeInbox, clearInboxes, taskEvents,
  };
}

test('task goes from open to done', () => {
  const { ctx, tasks, room, builder, reviewer, tester, create, taskEvents } = setup();
  const id = create();
  expect(tasks.get(id)).toMatchObject({
    roomId: room, title: 'Cart', detail: 'Details', role: 'builder', status: 'open', dependsOn: [], lease: 0,
    holderId: null, builderId: null, createdBy: 'user',
  });

  expect(tasks.claim(builder, id)).toEqual({ lease: 1 });
  expect(tasks.get(id)).toMatchObject({
    status: 'in_progress', holderId: builder, builderId: builder, leaseExpiresAt: ctx.clock.now + TEN_MINUTES,
  });
  expect(tasks.submit(builder, id, 1, work)).toMatchObject({
    status: 'review', holderId: null, leaseExpiresAt: null, builderId: builder, ...work,
  });
  expect(tasks.claim(reviewer, id)).toEqual({ lease: 2 });
  expect(tasks.get(id)).toMatchObject({ status: 'review', holderId: reviewer, builderId: builder });
  expect(tasks.finishCheck(reviewer, id, 2, 'pass', 'Looks right')).toMatchObject({
    status: 'testing', holderId: null, notes: 'Looks right',
  });
  expect(tasks.claim(tester, id)).toEqual({ lease: 3 });
  expect(tasks.finishCheck(tester, id, 3, 'pass', '')).toMatchObject({ status: 'done', holderId: null, notes: null });

  expect(tasks.list(room)).toEqual([tasks.get(id)]);
  expect(taskEvents().map((event) => (event.data.task as { status: string }).status)).toEqual([
    'open', 'in_progress', 'review', 'review', 'testing', 'testing', 'done',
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
    const now = () => at;
    const tasks = createTasks({ db, events: createEvents(db, now), now, newId: () => crypto.randomUUID() });
    const results = taskIds.map((taskId, i) => {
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

test('two agents claiming one task: exactly one wins', async () => {
  const dir = tempDir();
  const { ctx, tasks, addAgent, builder, create } = setup(dir);
  const rival = addAgent('ben', 'builder');
  const taskIds = Array.from({ length: 20 }, () => create());
  const barrier = new Int32Array(new SharedArrayBuffer(4));
  const src = new URL('../src/server/', import.meta.url).href;
  const agents = [builder, rival];
  const threads = agents.map(
    (agentId) =>
      new Worker(claimInThread, {
        eval: true,
        workerData: { src, path: join(dir, 'hub.db'), agentId, taskIds, at: ctx.clock.now, barrier },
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
      expect(outcomes).toContain(1);
      expect(outcomes).toContain('conflict');
      expect(tasks.get(id)).toMatchObject({ lease: 1, holderId: agents[outcomes.indexOf(1)] });
    });
  } finally {
    await Promise.all(threads.map((thread) => thread.terminate()));
  }
});

test('stale lease is rejected', () => {
  const { ctx, tasks, addAgent, builder, create } = setup();
  const rival = addAgent('ben', 'builder');
  const id = create();
  const first = tasks.claim(builder, id).lease;
  ctx.clock.now += TEN_MINUTES;
  expect(codeOf(() => tasks.submit(builder, id, first, work))).toBe('stale_lease');

  expect(tasks.claim(rival, id)).toEqual({ lease: 2 });
  expect(codeOf(() => tasks.submit(builder, id, first, work))).toBe('stale_lease');
  expect(codeOf(() => tasks.submit(builder, id, 2, work))).toBe('stale_lease');
  expect(codeOf(() => tasks.submit(rival, id, first, work))).toBe('stale_lease');
  expect(tasks.submit(rival, id, 2, work)).toMatchObject({ status: 'review', builderId: rival });
  expect(codeOf(() => tasks.submit(rival, id, 2, work))).toBe('stale_lease');
});

test('old lease stays stale when the same agent claims again', () => {
  const { ctx, tasks, builder, create } = setup();
  const id = create();
  tasks.claim(builder, id);
  ctx.clock.now += TEN_MINUTES;
  expect(tasks.claim(builder, id)).toEqual({ lease: 2 });
  expect(codeOf(() => tasks.block(builder, id, 1, 'stuck'))).toBe('stale_lease');
  expect(tasks.get(id).status).toBe('in_progress');
});

test('every transition missing from the table is refused', () => {
  const { ctx, tasks, builder, reviewer, tester, create, advance } = setup();
  const agents = { builder, reviewer, tester };
  type AgentName = keyof typeof agents;
  type Action = 'claim' | 'submit' | 'pass' | 'changes' | 'block' | 'reopen';

  const run: Record<Action, (agentId: string, id: string, lease: number) => unknown> = {
    claim: (agentId, id) => tasks.claim(agentId, id),
    submit: (agentId, id, lease) => tasks.submit(agentId, id, lease, work),
    pass: (agentId, id, lease) => tasks.finishCheck(agentId, id, lease, 'pass', ''),
    changes: (agentId, id, lease) => tasks.finishCheck(agentId, id, lease, 'changes', 'Fix it'),
    block: (agentId, id, lease) => tasks.block(agentId, id, lease, 'Stuck'),
    reopen: (_agentId, id) => tasks.reopen(id),
  };
  const claimAfter = (id: string, status: 'review' | 'testing', agentId: string) => {
    advance(id, status);
    tasks.claim(agentId, id);
  };
  /** Which agent may take each action, and the status it leads to. The owner reopens, so any agent stands in. */
  const states: Array<{
    status: TaskStatus;
    prepare(id: string): void;
    allowed: Partial<Record<Action, [AgentName | 'owner', TaskStatus]>>;
  }> = [
    { status: 'open', prepare: () => {}, allowed: { claim: ['builder', 'in_progress'] } },
    {
      status: 'in_progress',
      prepare: (id) => void tasks.claim(builder, id),
      allowed: { submit: ['builder', 'review'], block: ['builder', 'blocked'] },
    },
    { status: 'review', prepare: (id) => advance(id, 'review'), allowed: { claim: ['reviewer', 'review'] } },
    {
      status: 'review',
      prepare: (id) => claimAfter(id, 'review', reviewer),
      allowed: { pass: ['reviewer', 'testing'], changes: ['reviewer', 'open'], block: ['reviewer', 'blocked'] },
    },
    { status: 'testing', prepare: (id) => advance(id, 'testing'), allowed: { claim: ['tester', 'testing'] } },
    {
      status: 'testing',
      prepare: (id) => claimAfter(id, 'testing', tester),
      allowed: { pass: ['tester', 'done'], changes: ['tester', 'open'], block: ['tester', 'blocked'] },
    },
    { status: 'done', prepare: (id) => advance(id, 'done'), allowed: {} },
    {
      status: 'blocked',
      prepare: (id) => void tasks.block(builder, id, tasks.claim(builder, id).lease, 'Stuck'),
      allowed: { reopen: ['owner', 'open'] },
    },
  ];
  const lastEvent = () => ctx.db.sql.prepare('SELECT max(seq) AS seq FROM events').get()?.seq;

  for (const { status, prepare, allowed } of states) {
    for (const action of Object.keys(run) as Action[]) {
      for (const agent of Object.keys(agents) as AgentName[]) {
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

test('claiming needs the matching role, and nobody checks their own work', () => {
  const { ctx, tasks, builder, reviewer, tester, create, advance } = setup();
  const id = create();
  expect(() => tasks.claim(reviewer, id)).toThrow(/builder/);
  advance(id, 'review');
  expect(codeOf(() => tasks.claim(tester, id))).toBe('forbidden');

  // Roles are fixed today, so change it by hand to prove the rule doesn't rest on that.
  const setRole = ctx.db.sql.prepare('UPDATE agents SET role = ? WHERE id = ?');
  setRole.run('reviewer', builder);
  expect(() => tasks.claim(builder, id)).toThrow(/own work/);
  tasks.finishCheck(reviewer, id, tasks.claim(reviewer, id).lease, 'pass', '');
  setRole.run('tester', builder);
  expect(() => tasks.claim(builder, id)).toThrow(/own work/);
});

test('task in another room cannot be claimed or changed', () => {
  const { rooms, tasks, addAgent, builder, create } = setup();
  const other = rooms.create({ name: 'Other', projectPath: 'C:\\other', goal: '' }).id;
  const outsider = addAgent('bo', 'builder', other);
  const id = create();
  expect(codeOf(() => tasks.claim(outsider, id))).toBe('not_found');
  const { lease } = tasks.claim(builder, id);
  expect(codeOf(() => tasks.submit(outsider, id, lease, work))).toBe('not_found');
  expect(codeOf(() => tasks.claim(builder, 'missing'))).toBe('not_found');
  expect(codeOf(() => tasks.create({ roomId: other, title: 'x', detail: 'x', createdBy: builder }))).toBe('forbidden');
});

test('paused room refuses new claims but lets current work finish', () => {
  const { rooms, tasks, room, builder, create } = setup();
  const [started, waiting] = [create(), create()];
  const { lease } = tasks.claim(builder, started);
  rooms.setPaused(room, 'Turn limit reached');
  expect(() => tasks.claim(builder, waiting)).toThrow(/paused.*Turn limit reached/);
  expect(tasks.submit(builder, started, lease, work).status).toBe('review');
  rooms.setPaused(room, null);
  expect(tasks.claim(builder, waiting)).toEqual({ lease: 1 });
});

test('lease can be renewed until it runs out', () => {
  const { ctx, tasks, addAgent, builder, create } = setup();
  const rival = addAgent('ben', 'builder');
  const [mine, theirs] = [create(), create()];
  tasks.claim(builder, mine);
  tasks.claim(rival, theirs);
  ctx.clock.now += TEN_MINUTES - 1;
  tasks.renew(builder);
  expect(tasks.get(mine).leaseExpiresAt).toBe(ctx.clock.now + TEN_MINUTES);
  ctx.clock.now += 1;
  tasks.renew(rival);
  expect(codeOf(() => tasks.submit(rival, theirs, 1, work))).toBe('stale_lease');
  expect(tasks.submit(builder, mine, 1, work).status).toBe('review');
});

test('expired leases free their tasks once and wake whoever can claim them', () => {
  const { ctx, tasks, builder, reviewer, tester, create, advance, takeInbox, clearInboxes, taskEvents } = setup();
  const [building, reviewing, live, untouched] = [create('Building'), create('Reviewing'), create('Live'), create('Untouched')];
  tasks.claim(builder, building);
  advance(reviewing, 'review');
  tasks.claim(reviewer, reviewing);
  ctx.clock.now += TEN_MINUTES;
  tasks.claim(builder, live);
  clearInboxes();
  const eventsBefore = taskEvents().length;

  expect(tasks.expire()).toEqual([building, reviewing]);
  expect(tasks.get(building)).toMatchObject({ status: 'open', holderId: null, leaseExpiresAt: null, lease: 1 });
  expect(tasks.get(reviewing)).toMatchObject({ status: 'review', holderId: null, leaseExpiresAt: null, lease: 2 });
  expect(tasks.get(live).status).toBe('in_progress');
  expect(tasks.get(untouched).status).toBe('open');
  expect(taskEvents()).toHaveLength(eventsBefore + 2);
  expect(takeInbox(builder)).toMatchObject([{ taskId: building, from: 'hub', direct: true }]);
  expect(takeInbox(reviewer)).toMatchObject([{ taskId: reviewing, from: 'hub', direct: true }]);
  expect(takeInbox(tester)).toEqual([]);

  expect(tasks.expire()).toEqual([]);
  expect(takeInbox(builder)).toEqual([]);
  expect(tasks.claim(reviewer, reviewing)).toEqual({ lease: 3 });
});

test('expired review can be claimed before expire() runs', () => {
  const { ctx, tasks, addAgent, reviewer, create, advance } = setup();
  const second = addAgent('ray', 'reviewer');
  const id = create();
  advance(id, 'review');
  tasks.claim(reviewer, id);
  expect(() => tasks.claim(second, id)).toThrow(/rae/);
  ctx.clock.now += TEN_MINUTES;
  expect(tasks.claim(second, id)).toEqual({ lease: 3 });
  expect(tasks.expire()).toEqual([]);
});

test('task with unfinished dependency cannot be claimed', () => {
  const { tasks, builder, create, advance, takeInbox, clearInboxes } = setup();
  const [api, page] = [create('API'), create('Page')];
  clearInboxes();
  const checkout = create('Checkout', [api, page, api]);
  expect(tasks.get(checkout).dependsOn).toEqual([api, page]);
  expect(takeInbox(builder)).toEqual([]);
  expect(() => tasks.claim(builder, checkout)).toThrow(/API.*Page/);

  advance(api, 'done');
  expect(takeInbox(builder)).toEqual([]);
  expect(codeOf(() => tasks.claim(builder, checkout))).toBe('conflict');
  advance(page, 'done');
  expect(takeInbox(builder)).toMatchObject([{ taskId: checkout, from: 'hub', direct: true }]);
  expect(tasks.claim(builder, checkout)).toEqual({ lease: 1 });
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

test('requested changes reopen the task and message the builder', () => {
  const { tasks, addAgent, builder, reviewer, tester, create, advance, takeInbox, clearInboxes } = setup();
  const otherBuilder = addAgent('ben', 'builder');
  const id = create();
  const requestChanges = (checker: string) => {
    const { lease } = tasks.claim(checker, id);
    clearInboxes();
    expect(codeOf(() => tasks.finishCheck(checker, id, lease, 'changes', ' '))).toBe('invalid');
    expect(tasks.finishCheck(checker, id, lease, 'changes', 'Total is wrong')).toMatchObject({
      status: 'open', holderId: null, notes: 'Total is wrong', builderId: builder,
    });
    const inbox = takeInbox(builder);
    expect(inbox).toMatchObject([{ from: 'hub', direct: true, taskId: id }]);
    expect(inbox[0]?.text).toContain('Total is wrong');
    expect(takeInbox(otherBuilder)).toMatchObject([{ from: 'hub', direct: true, taskId: id }]);
  };
  advance(id, 'review');
  requestChanges(reviewer);
  advance(id, 'testing');
  requestChanges(tester);
});

test('each step wakes the agents who can take the next one, once', () => {
  const { messages, tasks, addAgent, builder, reviewer, tester, create, clearInboxes } = setup();
  const secondReviewer = addAgent('ray', 'reviewer');
  const agents = { builder, reviewer, secondReviewer, tester };
  const woken = () => {
    const names = Object.entries(agents).flatMap(([name, id]) =>
      messages.pending(id).filter((message) => message.direct).map(() => name),
    );
    clearInboxes();
    return names;
  };
  const id = create();
  expect(woken()).toEqual(['builder']);
  tasks.claim(builder, id);
  expect(woken()).toEqual([]);
  tasks.submit(builder, id, 1, work);
  expect(woken()).toEqual(['reviewer', 'secondReviewer']);
  tasks.finishCheck(reviewer, id, tasks.claim(reviewer, id).lease, 'pass', '');
  expect(woken()).toEqual(['tester']);
  tasks.block(tester, id, tasks.claim(tester, id).lease, 'No browser');
  expect(woken()).toEqual([]);
  tasks.reopen(id);
  expect(woken()).toEqual(['builder']);
});

test('blocking tells you why, and reopening clears the reason', () => {
  const { ctx, tasks, room, builder, create } = setup();
  const id = create();
  const { lease } = tasks.claim(builder, id);
  expect(codeOf(() => tasks.block(builder, id, lease, ''))).toBe('invalid');
  expect(tasks.block(builder, id, lease, 'Need an API key')).toMatchObject({
    status: 'blocked', blockedReason: 'Need an API key', holderId: null,
  });
  const told = ctx.events.after(room, 0, 1000).filter((event) => event.type === 'message.created').at(-1);
  expect(told?.data.message).toMatchObject({
    from: 'hub', to: 'user', taskId: id, text: expect.stringContaining('Need an API key'),
  });
  expect(tasks.reopen(id)).toMatchObject({ status: 'open', blockedReason: null });
  expect(tasks.claim(builder, id)).toEqual({ lease: 2 });
});

test('status change resets the no-progress count', () => {
  const { rooms, messages, tasks, room, builder, reviewer, create } = setup();
  const chat = () => messages.send({ roomId: room, from: builder, to: reviewer, text: 'hi' });
  const count = () => rooms.get(room).messagesWithoutProgress;
  chat();
  const id = create();
  expect(count()).toBe(1);
  tasks.claim(builder, id);
  expect(count()).toBe(0);
  chat();
  tasks.submit(builder, id, 1, work);
  expect(count()).toBe(0);
  chat();
  tasks.claim(reviewer, id);
  expect(count()).toBe(1);
});

test('task text is checked, and the longest allowed notes still reach the builder', () => {
  const { tasks, room, builder, reviewer, create, advance, takeInbox, clearInboxes } = setup();
  const task = { roomId: room, title: 'Cart', detail: 'x', createdBy: 'user' };
  for (const title of [' ', 'two\nlines', 'x'.repeat(201)]) {
    expect(codeOf(() => tasks.create({ ...task, title })), title).toBe('invalid');
  }
  expect(codeOf(() => tasks.create({ ...task, detail: '' }))).toBe('invalid');
  expect(codeOf(() => tasks.create({ ...task, role: 'tester' }))).toBe('invalid');

  const id = create('é'.repeat(200));
  advance(id, 'review');
  const { lease } = tasks.claim(reviewer, id);
  clearInboxes();
  const longest = 'x'.repeat(16 * 1024);
  expect(codeOf(() => tasks.finishCheck(reviewer, id, lease, 'changes', `${longest}x`))).toBe('invalid');
  tasks.finishCheck(reviewer, id, lease, 'changes', longest);
  expect(takeInbox(builder)[0]?.text).toContain(longest);
});

test('failure part way through a step undoes all of it', () => {
  const { ctx, tasks, builder, create } = setup();
  const id = create();
  const { lease } = tasks.claim(builder, id);
  const before = tasks.get(id);
  ctx.db.sql.exec("CREATE TRIGGER fail BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'disk trouble'); END");
  expect(() => tasks.submit(builder, id, lease, work)).toThrow('disk trouble');
  expect(tasks.get(id)).toEqual(before);
});
