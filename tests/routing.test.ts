import { expect, test } from 'vitest';
import { createMessages } from '../src/server/messages.ts';
import { createNotes } from '../src/server/notes.ts';
import { createRooms } from '../src/server/rooms.ts';
import { createTasks, type Part } from '../src/server/tasks.ts';
import { createUsage } from '../src/server/usage.ts';
import type { Agent, Level, Message, Role, Size } from '../src/shared/types.ts';
import { codeOf, tempProject, testCtx } from './helpers.ts';

const MINUTE = 60_000;
const work = { commit: 'abc123', summary: 'Done' };

function setup() {
  let ids = 0;
  // Ids in order, so the agent added first wins when nothing else decides.
  const ctx = { ...testCtx(), newId: () => `id-${String(++ids).padStart(4, '0')}` };
  const [rooms, messages, tasks, usage, notes] = [createRooms(ctx), createMessages(ctx), createTasks(ctx), createUsage(ctx), createNotes(ctx)];
  const room = rooms.create({ name: 'Shop', projectPath: tempProject(), goal: '' }).id;
  const add = (name: string, roles: Role | Role[], level: Level = 'strong', more: Partial<Pick<Agent, 'mode' | 'platform'>> = {}) => {
    const { id } = rooms.addAgent({ roomId: room, name, platform: name, roles: [roles].flat(), mode: 'hub', level, ...more });
    tasks.route(room);
    return id;
  };
  const planner = add('pat', 'planner');
  const create = (title: string, dependsOn?: string[]) =>
    tasks.create({ roomId: room, title, detail: 'x', createdBy: 'user', dependsOn }).id;
  const plan = (id: string, size?: Size, parts?: Part[]) =>
    tasks.submitPlan(planner, id, tasks.claim(planner, id).lease, 'The plan', { size, parts });
  /** A planned task of this size. */
  const ready = (title: string, size: Size = 'standard') => {
    const id = create(title);
    plan(id, size);
    return id;
  };
  const claim = (id: string) => {
    const agentId = tasks.get(id).assignedTo!;
    return { agentId, lease: tasks.claim(agentId, id).lease };
  };
  const build = (id: string) => {
    const { agentId, lease } = claim(id);
    tasks.submit(agentId, id, lease, work);
  };
  const check = (id: string, verdict: 'pass' | 'changes', text = 'Notes') => {
    const { agentId, lease } = claim(id);
    return tasks.finishCheck(agentId, id, lease, verdict, text);
  };
  const setStatus = (agentId: string, status: Agent['status']) => {
    rooms.setAgentStatus(agentId, status);
    tasks.route(room);
  };
  /** Moves time on, a sweep every minute, as the hub does. */
  const wait = (minutes: number) => {
    for (let n = 0; n < minutes; n++) {
      ctx.clock.now += MINUTE;
      tasks.expire();
    }
  };
  const inbox = (agentId: string) => messages.pending(agentId).map(({ text }) => text);
  /** Which task each message is about. */
  const offers = (agentId: string) => messages.pending(agentId).map(({ taskId }) => taskId);
  const told = () =>
    ctx.events.after(room, 0, 10_000).flatMap(({ data }) => {
      const message = data.message as Message | undefined;
      return message?.to === 'user' ? [message.text] : [];
    });
  const lastSeq = () => ctx.events.after(room, 0, 10_000).at(-1)?.seq;
  return {
    ctx, rooms, messages, tasks, usage, notes, room, add, planner, create, plan, ready, claim, build, check, setStatus, wait, inbox,
    offers, told, lastSeq,
  };
}

test('only the assigned agent can claim, and an unclaimed stage moves on after 5 minutes', () => {
  const { tasks, add, ready, wait, offers, lastSeq, told } = setup();
  const [a, b] = [add('a', 'builder', 'standard'), add('b', 'builder', 'standard')];
  const id = ready('Cart');
  expect(tasks.get(id)).toMatchObject({ assignedTo: a, assignReason: 'a: standard, usage not reported.' });
  expect([offers(a), offers(b)]).toEqual([[id], []]);
  expect(tasks.claimable(b)).toEqual([]);
  expect(() => tasks.claim(b, id)).toThrow(/^a has "Cart".*a: standard/);

  wait(4);
  expect(tasks.get(id).assignedTo).toBe(a);
  wait(1);
  expect(tasks.get(id)).toMatchObject({ assignedTo: b, passedOver: [a] });
  expect(codeOf(() => tasks.claim(a, id))).toBe('conflict');
  // Everyone has had a turn, so it stays where it is, without more messages.
  wait(5);
  const seq = lastSeq();
  wait(30);
  expect(lastSeq()).toBe(seq);
  expect([offers(a), offers(b)]).toEqual([[id], [id]]);
  expect(tasks.claim(b, id).lease).toBe(2);
  expect(told()).toEqual([]);
});

test('a busy agent keeps its next stage unless someone free can take it, and hears of it once it can claim', () => {
  const { rooms, tasks, add, ready, claim, wait, offers, inbox } = setup();
  const a = add('a', 'builder', 'standard');
  const [first, second] = [ready('First'), ready('Second')];
  const { lease } = claim(first);
  const third = ready('Third');
  // It was told about the second before it was busy.
  expect(offers(a)).toEqual([first, second]);
  const keepBusy = (minutes: number) => {
    for (let n = 0; n < minutes; n++) {
      tasks.renew(a);
      wait(1);
    }
  };
  keepBusy(20);
  expect(tasks.get(third)).toMatchObject({ assignedTo: a, offeredAt: null, passedOver: [] });
  tasks.submit(a, first, lease, work);
  expect(offers(a)).toEqual([first, second, third]);
  // Working on something else, it still has its time to claim.
  rooms.setAgentStatus(a, 'working');
  wait(20);
  expect(tasks.get(second)).toMatchObject({ assignedTo: a, passedOver: [] });

  const b = add('b', 'builder', 'standard');
  expect(tasks.get(second).assignedTo).toBe(a);
  claim(second);
  expect(tasks.get(third).assignedTo).toBe(b);
  expect(inbox(b)).toEqual([expect.stringMatching(/"Third" is ready to build, and you were chosen/)]);
});

test('time in a paused room or with the hub off does not count', () => {
  const { ctx, rooms, tasks, room, add, ready, wait } = setup();
  const [a, b] = [add('a', 'builder', 'standard'), add('b', 'builder', 'standard')];
  const id = ready('Cart');
  rooms.setPaused(room, 'Lunch');
  wait(60);
  expect(tasks.claimable(a)).toEqual([]);
  rooms.setPaused(room, null);
  wait(4);
  expect(tasks.get(id).assignedTo).toBe(a);
  ctx.clock.now += 60 * MINUTE;
  tasks.restartWaits();
  wait(4);
  expect(tasks.get(id).assignedTo).toBe(a);
  wait(1);
  expect(tasks.get(id).assignedTo).toBe(b);
});

test('the hub picks again when agents change, and says nothing when the choice stays', () => {
  const { rooms, tasks, room, add, ready, setStatus, offers, told, lastSeq } = setup();
  const a = add('a', 'builder', 'strong');
  const id = ready('Docs', 'light');
  const now = () => tasks.get(id).assignedTo;
  expect(now()).toBe(a);
  const seq = lastSeq();
  tasks.route(room);
  expect(lastSeq()).toBe(seq);

  const b = add('b', 'builder', 'light');
  expect(now(), 'added').toBe(b);
  for (const status of ['paused', 'failed', 'away', 'stopped'] as const) {
    setStatus(b, status);
    expect(now(), status).toBe(a);
    setStatus(b, 'idle');
    expect(now(), `${status} is over`).toBe(b);
  }
  rooms.updateAgent(b, { level: 'strong' });
  tasks.route(room);
  expect(now(), 'equals').toBe(b);
  rooms.updateAgent(a, { level: 'light' });
  tasks.route(room);
  expect(now(), 'better fit').toBe(a);
  expect(offers(a)).toHaveLength(6);

  setStatus(a, 'paused');
  setStatus(b, 'failed');
  tasks.route(room);
  expect(tasks.get(id)).toMatchObject({ assignedTo: null, assignReason: 'Every light or stronger builder is paused, failed or away: a, b.' });
  expect(() => tasks.claim(a, id)).toThrow(/can't be claimed now.*paused/);
  expect(told()).toEqual([expect.stringMatching(/"Docs" is ready to build.*Resume one of them, or assign another builder/)]);
  // The same situation again, after it was over.
  setStatus(a, 'idle');
  setStatus(a, 'paused');
  expect(told()).toHaveLength(2);
});

test('major work waits for the reset instead of going to a light agent, and the owner is told when', () => {
  const { ctx, tasks, usage, add, ready, create, plan, told, offers } = setup();
  const [strong, light] = [add('big', 'builder', 'strong'), add('small', 'builder', 'light')];
  const [major, minor] = [ready('Accounts', 'major'), ready('Docs', 'light')];
  expect([tasks.get(major).assignedTo, tasks.get(minor).assignedTo]).toEqual([strong, light]);
  const resetsAt = ctx.clock.now + 60 * MINUTE;
  usage.record('big', { limits: [{ label: '5 hours', usedPercent: 100, resetsAt }] });
  const reason = /^No strong builder is available, because of usage limits: big\. It waits until \d{4}-\d\d-\d\d \d\d:\d\d\.$/;
  expect(tasks.get(major)).toMatchObject({ assignedTo: null, assignReason: expect.stringMatching(reason) });
  const waiting = () => told().filter((text) => text.includes('usage limits: big'));
  expect(waiting()).toEqual([expect.stringMatching(/"Accounts".*It waits until .*You can assign another builder instead/)]);
  // More work in the same situation isn't news.
  plan(create('Payments'), 'major');
  expect(waiting()).toHaveLength(1);
  expect(tasks.get(minor).assignedTo).toBe(light);

  ctx.clock.now = resetsAt;
  usage.expire();
  expect(tasks.get(major).assignedTo).toBe(strong);
  expect(offers(strong).filter((id) => id === major)).toHaveLength(2);
});

test('room without a strong agent uses its strongest and says so once', () => {
  const { tasks, add, ready, told } = setup();
  const [standard] = [add('mid', 'builder', 'standard'), add('small', 'builder', 'light')];
  for (const title of ['One', 'Two']) expect(tasks.get(ready(title, 'major')).assignedTo).toBe(standard);
  expect(told()).toEqual([expect.stringMatching(/"One" needs a stronger builder than this room has\. mid: standard, the strongest builder here/)]);
  // Another role is another notice.
  const id = tasks.list(tasks.get(ready('Three', 'major')).roomId)[0]!.id;
  add('ray', 'reviewer', 'light');
  tasks.submit(standard, id, tasks.claim(standard, id).lease, work);
  expect(told()).toHaveLength(2);
});

test('task sent back twice moves up one size, once per two', () => {
  const { tasks, add, ready, build, check, inbox } = setup();
  const [light, standard, strong] = [add('small', 'builder', 'light'), add('mid', 'builder', 'standard'), add('big', 'builder', 'strong')];
  add('rae', 'reviewer');
  add('tia', 'tester');
  const id = ready('Total', 'light');
  const rounds: unknown[] = [];
  for (let round = 1; round <= 6; round++) {
    build(id);
    // Tests count as much as reviews.
    if (round % 2 === 0) check(id, 'pass');
    const { size, assignedTo, sendBacks, changesRequested } = check(id, 'changes', `Round ${round}`);
    expect({ sendBacks, changesRequested }).toEqual({ sendBacks: round, changesRequested: true });
    rounds.push([size, assignedTo]);
  }
  expect(rounds).toEqual([
    ['light', light], ['standard', standard], ['standard', standard], ['major', strong], ['major', strong], ['major', strong],
  ]);
  // Whoever takes over gets the notes.
  expect(inbox(standard)[0]).toMatch(/Changes were requested to "Total"[^]*Round 2/);
  build(id);
  expect(tasks.get(id)).toMatchObject({ changesRequested: false, assignReason: expect.stringContaining('rae') });
});

test('split plan creates ready parts in the right order', () => {
  const { tasks, notes, room, add, create, plan, ready, build, check, planner, offers } = setup();
  const [strong, light] = [add('big', 'builder', 'strong'), add('small', 'builder', 'light')];
  add('rae', 'reviewer');
  add('tia', 'tester');
  const finish = (id: string) => {
    build(id);
    check(id, 'pass');
    check(id, 'pass');
  };
  const earlier = ready('Database', 'light');
  const main = create('Accounts', [earlier]);
  const { partIds, ...planned } = plan(main, 'major', [
    { title: 'Rename users', plan: 'Rename', size: 'light', when: 'before' },
    { title: 'Write docs', plan: 'Docs', size: 'light', when: 'after' },
  ]);
  const [before, after] = partIds as [string, string];
  expect(planned).toMatchObject({ id: main, status: 'ready', size: 'major', dependsOn: [earlier, before], assignedTo: null });
  expect(tasks.get(before)).toMatchObject({
    title: 'Rename users', status: 'ready', plan: 'Rename', plannerId: planner, size: 'light', partOf: main, dependsOn: [earlier],
    detail: expect.stringContaining('"Accounts"'),
  });
  expect(tasks.get(after)).toMatchObject({ status: 'ready', partOf: main, dependsOn: [main], assignedTo: null });
  expect(notes.list(room, 'plan').map(({ title, text }) => [title, text])).toEqual([
    ['Database', 'The plan'], ['Accounts', 'The plan'], ['Rename users', 'Rename'], ['Write docs', 'Docs'],
  ]);
  const steps = [earlier, before, main, after].map((id) => {
    const { assignedTo } = tasks.get(id);
    finish(id);
    return assignedTo;
  });
  expect(steps).toEqual([light, light, strong, light]);
  expect(offers(light).filter((id) => id === after)).toHaveLength(1);
});

test('a new plan replaces the parts nobody has started, and leaves no duplicates', () => {
  const { tasks, notes, room, add, create, plan, build, check, claim } = setup();
  add('bo', 'builder');
  add('rae', 'reviewer');
  add('tia', 'tester');
  const part = (title: string, when: Part['when'], text = 'Do it'): Part => ({ title, plan: text, size: 'light', when });
  const main = create('Accounts');
  const [first, docs, tidy] = plan(main, 'major', [part('Rename', 'before'), part('Docs', 'after'), part('Tidy', 'after')]).partIds;
  const waitsForDocs = create('Publish', [docs!]);
  build(first!);
  check(first!, 'pass');
  check(first!, 'pass');
  const { agentId, lease } = claim(main);
  tasks.returnToPlanner(agentId, main, lease, 'Misses refunds');

  const again = tasks.claim(tasks.get(main).assignedTo!, main).lease;
  const planner = tasks.get(main).holderId!;
  const submit = (parts: Part[]) => tasks.submitPlan(planner, main, again, 'Better', { size: 'major', parts });
  const before = tasks.list(room);
  expect(() => submit([part(' rename', 'before')])).toThrow(/"Rename" is already a part of this task and is done/);
  expect(tasks.list(room)).toEqual(before);
  const [docsAgain] = submit([part('Docs', 'after', 'With refunds')]).partIds;
  expect(tasks.list(room).filter(({ partOf }) => partOf === main).map(({ id, title, status }) => [id, title, status])).toEqual([
    [first, 'Rename', 'done'], [docs, 'Docs', 'cancelled'], [tidy, 'Tidy', 'cancelled'], [docsAgain, 'Docs', 'ready'],
  ]);
  expect(tasks.get(main)).toMatchObject({ dependsOn: [first], status: 'ready' });
  expect(tasks.get(waitsForDocs).dependsOn).toEqual([main]);
  expect(codeOf(() => create('Late', [tidy!]))).toBe('conflict');
  expect(codeOf(() => tasks.assign(tidy!, agentId))).toBe('conflict');
  expect(notes.list(room, 'progress').at(-1)?.text).toMatch(/Split off: "Docs"\. Cancelled from the last plan: "Docs", "Tidy"\.$/);
});

test('split plan is checked as a whole', () => {
  const { tasks, notes, room, create, planner } = setup();
  const id = create('Cart');
  const { lease } = tasks.claim(planner, id);
  const part = (title: string, plan = 'x'): Part => ({ title, plan, size: 'light', when: 'after' });
  const many = Array.from({ length: 7 }, (_, n) => part(`Part ${n}`));
  for (const parts of [many, [part('A'), part('a ')], [part('')], [part('two\nlines')], [part('A', ' ')], [part('A'), part('B', 'x'.repeat(4097))]]) {
    expect(codeOf(() => tasks.submitPlan(planner, id, lease, 'Plan', { parts }))).toBe('invalid');
  }
  expect(tasks.list(room)).toHaveLength(1);
  expect(notes.list(room, 'plan')).toEqual([]);
  expect(tasks.submitPlan(planner, id, lease, 'Plan', { parts: many.slice(1) }).partIds).toHaveLength(6);
});

test('owner assigns a stage to anyone with the role, until the stage ends', () => {
  const { ctx, rooms, tasks, room, add, ready, build, wait, setStatus, offers } = setup();
  const [strong, light] = [add('big', ['builder', 'reviewer'], 'strong'), add('small', ['builder', 'reviewer'], 'light')];
  const id = ready('Accounts', 'major');
  expect(tasks.get(id).assignedTo).toBe(strong);
  expect(tasks.assign(id, light)).toMatchObject({ assignedTo: light, assignedByOwner: true, assignReason: 'Assigned by the user.' });
  tasks.assign(id, light);
  expect(offers(light)).toEqual([id]);
  setStatus(light, 'paused');
  wait(30);
  expect(tasks.get(id).assignedTo).toBe(light);
  // Giving the task up doesn't end the stage.
  setStatus(light, 'idle');
  tasks.claim(light, id);
  expect(codeOf(() => tasks.assign(id, strong))).toBe('conflict');
  wait(10);
  expect(tasks.get(id)).toMatchObject({ status: 'ready', assignedTo: light, assignedByOwner: true });
  expect(offers(light)).toEqual([id, id]);
  build(id);
  expect(tasks.get(id)).toMatchObject({ status: 'review', assignedTo: strong, assignedByOwner: false });

  const elsewhere = rooms.create({ name: 'Other', projectPath: 'C:\\other', goal: '' }).id;
  const outsider = rooms.addAgent({ roomId: elsewhere, name: 'x', platform: 'x', roles: ['reviewer'], mode: 'hub' }).id;
  const before = ctx.events.after(room, 0, 10_000);
  for (const [agentId, code] of [[light, 'forbidden'], [add('bo', 'builder'), 'forbidden'], [outsider, 'not_found'], ['missing', 'not_found']] as const) {
    expect(codeOf(() => tasks.assign(id, agentId)), code).toBe(code);
  }
  // Only the new agent was announced.
  expect(ctx.events.after(room, 0, 10_000)).toHaveLength(before.length + 1);

  // A choice made early is passed on when the task can start.
  const main = tasks.create({ roomId: room, title: 'Later', detail: 'x', createdBy: 'user', dependsOn: [id] }).id;
  tasks.submitPlan(tasks.get(main).assignedTo!, main, tasks.claim(tasks.get(main).assignedTo!, main).lease, 'Plan');
  tasks.assign(main, light);
  expect(offers(light)).not.toContain(main);
  add('tia', 'tester');
  for (let n = 0; n < 2; n++) {
    const { assignedTo } = tasks.get(id);
    tasks.finishCheck(assignedTo!, id, tasks.claim(assignedTo!, id).lease, 'pass', '');
  }
  expect(offers(light).at(-1)).toBe(main);
});

test('helper question goes to a free light agent and never needs the turn', () => {
  const { ctx, rooms, messages, tasks, room, add, ready, claim, inbox } = setup();
  const strong = add('big', 'builder', 'strong');
  expect(tasks.askHelper(strong, 'Where?')).toBeNull();
  const [mid, small] = [add('mid', 'tester', 'standard'), add('small', 'tester', 'light')];
  // The hub can't wake the owner's own session, so it must have called recently.
  const mine = add('mine', 'tester', 'light', { mode: 'joined' });
  const id = ready('Cart', 'major');
  claim(id);
  const count = () => rooms.get(room).messagesWithoutProgress;
  const start = count();

  expect(tasks.askHelper(strong, 'Where is the login checked?', id)?.id).toBe(small);
  expect(messages.pending(small)).toMatchObject([{ from: strong, to: small, direct: true, taskId: id }]);
  expect(inbox(small)[0]).toMatch(/^Where is the login checked\?\n\n\(big asked.*hub_send_message to "big"/);
  expect(tasks.held(small)).toBeUndefined();
  // One question per helper, and two per asker.
  expect(tasks.askHelper(strong, 'And logout?')?.id).toBe(mid);
  expect(codeOf(() => tasks.askHelper(strong, 'And sign-up?'))).toBe('conflict');
  expect(tasks.askHelper(small, 'Help?')).toBeNull();
  messages.send({ roomId: room, from: small, to: strong, text: 'In auth.ts' });
  expect(inbox(strong).at(-1)).toBe('In auth.ts');
  // Two questions and one answer count like any other messages.
  expect(count()).toBe(start + 3);
  expect(tasks.askHelper(strong, 'And sign-up?')?.id).toBe(small);

  ctx.clock.now += 11 * MINUTE;
  tasks.renew(strong);
  rooms.seen(mine);
  rooms.setAgentStatus(small, 'working');
  expect(tasks.askHelper(strong, 'Unanswered ones no longer count')?.id).toBe(mine);

  expect(codeOf(() => tasks.askHelper(strong, ' '))).toBe('invalid');
  expect(codeOf(() => tasks.askHelper(strong, 'x', 'missing'))).toBe('not_found');
  rooms.setPaused(room, 'Lunch');
  expect(codeOf(() => tasks.askHelper(strong, 'x'))).toBe('conflict');
});
