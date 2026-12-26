import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { request, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, onTestFinished, test, vi } from 'vitest';
import { openDb } from '../src/server/db.ts';
import { startHub } from '../src/server/main.ts';
import type { HubEvent } from '../src/shared/types.ts';
import { gitProject, tempDir, tempProject, testServer } from './helpers.ts';

type Reply = { status: number; headers: IncomingHttpHeaders; text: string };

/** Unlike `fetch`, this can send any Host and Origin. */
function send(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const sent = request(url, { method: options.method ?? 'GET', headers: options.headers });
    sent.on('error', reject);
    sent.on('response', (response) => {
      let text = '';
      response.setEncoding('utf8').on('data', (chunk) => (text += chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, text }));
    });
    sent.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve({ status: 101, headers: response.headers, text: '' });
    });
    sent.end(options.body);
  });
}

const handshake = {
  connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
};

/** Connects as a browser does, with the token in the subprotocols. */
function listen(url: string, token: string, room: string, after?: number) {
  const query = after === undefined ? '' : `&after=${after}`;
  const socket = new WebSocket(`${url.replace('http', 'ws')}/ws?room=${room}${query}`, ['agent-hub', `agent-hub.token.${token}`]);
  const received: HubEvent[] = [];
  const waiting: Array<() => void> = [];
  socket.addEventListener('message', ({ data }) => {
    received.push(JSON.parse(String(data)));
    for (const check of waiting) check();
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    socket.addEventListener('close', ({ code, reason }) => resolve({ code, reason }));
  });
  /** Resolves once this many events have arrived. */
  const count = (wanted: number) =>
    new Promise<HubEvent[]>((resolve) => {
      const check = () => received.length >= wanted && resolve(received);
      waiting.push(check);
      check();
    });
  onTestFinished(() => socket.close());
  return { socket, received, closed, count };
}

test('every request needs a token, checked before the body is read', async () => {
  const { url, auth, addAgent } = await testServer();
  const { id, token } = addAgent('bo', ['builder']);
  auth.revoke(id);
  const json = { 'content-type': 'application/json' };
  for (const path of ['/mcp', '/api/rooms', '/nothing']) {
    for (const body of ['{ broken', 'x'.repeat(300 * 1024)]) {
      for (const headers of [json, { ...json, authorization: `Bearer ${token}` }, { ...json, authorization: auth.uiToken() }]) {
        const reply = await send(url + path, { method: 'POST', headers, body });
        expect(reply.status).toBe(401);
        expect(JSON.parse(reply.text).error).toBe('unauthorized');
      }
    }
  }
  expect((await send(`${url}/api/rooms?token=${auth.uiToken()}`)).status).toBe(401);
  expect((await send(`${url}/api/rooms`, { headers: { 'sec-websocket-protocol': `agent-hub.token.${auth.uiToken()}` } })).status).toBe(401);
  expect((await send(`${url}/api/rooms`, { method: 'OPTIONS' })).status).toBe(401);
});

test('agent token cannot use /api, and the interface token cannot use /mcp', async () => {
  const { api, room, addAgent } = await testServer();
  const { token } = addAgent('bo', ['builder']);
  for (const [method, path] of [
    ['GET', '/api/rooms'], ['GET', `/api/rooms/${room}`], ['POST', `/api/rooms/${room}/agents`],
    ['POST', `/api/rooms/${room}/resume`], ['POST', '/api/tasks/x/reopen'],
    ['POST', '/api/tasks/x/assign'], ['POST', '/api/agents/x'], ['POST', '/api/approvals/x'], ['POST', '/api/runs/x/stop'],
    ['POST', '/api/runs/x/input'], ['GET', '/api/runs/x/output'], ['POST', '/api/products/x/confirm'], ['POST', '/api/agents/x/resume'],
    ...['start', 'close', 'keep', 'merge', 'forget-command', 'note-settings'].map((action) => ['POST', `/api/rooms/${room}/${action}`] as const), ['GET', `/ws?room=${room}`],
  ] as const) {
    expect(await api(method, path, undefined, token), path).toMatchObject({ status: 403, body: { error: 'forbidden' } });
  }
  expect((await api('POST', '/mcp', {})).status).toBe(403);
  expect((await api('GET', '/nothing')).status).toBe(404);
});

test('foreign Origin is refused', async () => {
  const { url, auth, room } = await testServer();
  const authorization = `Bearer ${auth.uiToken()}`;
  const { port } = new URL(url);
  const rooms = (origin: string) => send(`${url}/api/rooms`, { headers: { authorization, origin } });
  const socket = (origin: string) => send(`${url}/ws?room=${room}`, { headers: { ...handshake, authorization, origin } });
  for (const origin of ['http://evil.example', 'null', 'http://127.0.0.1', `https://127.0.0.1:${port}`, `http://127.0.0.1:${port}.evil.example`]) {
    const reply = await rooms(origin);
    expect(reply.status, origin).toBe(403);
    expect(Object.keys(reply.headers).join()).not.toMatch(/access-control/);
    expect((await socket(origin)).status, origin).toBe(403);
  }
  for (const origin of [url, `http://localhost:${port}`]) {
    const reply = await rooms(origin);
    expect(reply.status, origin).toBe(200);
    expect(Object.keys(reply.headers).join()).not.toMatch(/access-control/);
    expect((await socket(origin)).status, origin).toBe(101);
  }
});

test('foreign Host is refused', async () => {
  const { url, auth, room } = await testServer();
  const authorization = `Bearer ${auth.uiToken()}`;
  const { port } = new URL(url);
  const rooms = (host: string) => send(`${url}/api/rooms`, { headers: { authorization, host } });
  for (const host of ['evil.example', `evil.example:${port}`, '127.0.0.1', '127.0.0.1:1', `127.0.0.1.evil.example:${port}`]) {
    expect((await rooms(host)).status, host).toBe(403);
    const reply = await send(`${url}/ws?room=${room}`, { headers: { ...handshake, authorization, host } });
    expect(reply.status, host).toBe(403);
  }
  expect((await rooms(`localhost:${port}`)).status).toBe(200);
});

test('bad requests get a clear status and change nothing', async () => {
  const { url, api, auth, room, ctx } = await testServer();
  const authorization = `Bearer ${auth.uiToken()}`;
  const path = `/api/rooms/${room}/messages`;
  const before = ctx.events.after(room, 0, 100);
  const post = (type: string | undefined, body: string) =>
    send(url + path, { method: 'POST', headers: { authorization, ...(type && { 'content-type': type }) }, body });
  const message = JSON.stringify({ to: 'all', text: 'hi' });
  expect((await post('application/json', '{ broken')).status).toBe(400);
  expect((await post('application/json', 'null')).status).toBe(400);
  expect((await post('application/json', '')).status).toBe(400);
  expect((await post('application/json', JSON.stringify({ to: 'all', text: 'x'.repeat(256 * 1024) }))).status).toBe(413);
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', undefined]) {
    expect((await post(type, message)).status, type).toBe(415);
  }

  const refused = async (status: number, error: string, at: string, body?: unknown) =>
    expect(await api('POST', at, body), at).toMatchObject({ status, body: { error, message: expect.any(String) } });
  await refused(400, 'invalid', path, { to: 'all' });
  await refused(400, 'invalid', path, { to: 'all', text: 'hi', from: 'hub' });
  await refused(400, 'invalid', path, { to: 'user', text: 'hi' });
  await refused(404, 'not_found', path, { to: 'nobody', text: 'hi' });
  await refused(404, 'not_found', '/api/rooms/missing/messages', { to: 'all', text: 'hi' });
  await refused(404, 'not_found', '/api/rooms/missing/pause');
  await refused(404, 'not_found', '/api/tasks/missing/reopen');
  await refused(400, 'invalid', `/api/rooms/${room}/goal`, { goal: ' ' });
  await refused(400, 'invalid', `/api/rooms/${room}/agents`, { name: 'a', platform: 'fake', roles: ['boss'], mode: 'hub' });
  await refused(400, 'invalid', `/api/rooms/${room}/agents`, { name: 'a', platform: 'fake', roles: [], mode: 'hub' });
  await refused(400, 'invalid', '/api/rooms', { name: 'x', projectPath: 'relative\\folder' });
  expect((await api('GET', '/api/rooms/missing')).status).toBe(404);
  expect(ctx.events.after(room, 0, 100)).toEqual(before);
});

test('unexpected failure is logged but not shown', async () => {
  const { api, ctx, room } = await testServer();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  ctx.db.sql.exec("CREATE TRIGGER fail BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'secret detail'); END");
  const reply = await api('POST', `/api/rooms/${room}/messages`, { to: 'all', text: 'hi' });
  expect(reply).toEqual({ status: 500, body: { error: 'internal', message: 'Something went wrong in the hub.' } });
  expect(log).toHaveBeenCalledOnce();
});

test('a message starts the room and says who answers', async () => {
  const { api, rooms } = await testServer();
  const { body } = await api('POST', '/api/rooms', { name: 'Blog', projectPath: gitProject(tempDir()).project });
  const id: string = body.room.id;
  const ask = (to: string, who?: string) => api('POST', `/api/rooms/${id}/messages`, { to, text: 'What is this?', ...(who && { ask: who }) });
  expect((await ask('all', 'one')).body).toMatchObject({ answering: [] });
  expect((await api('GET', `/api/rooms/${id}`)).body.folder.isOpen).toBe(false);

  const add = (name: string, roles: ('planner' | 'builder')[]) => rooms.addAgent({ roomId: id, name, platform: 'fake', roles, mode: 'hub' }).id;
  const [, bob] = [add('Ann', ['builder']), add('Bob', ['planner'])];
  expect((await ask('all')).body).toMatchObject({ answering: [] });
  const first = (await ask('all', 'one')).body;
  expect(first).toMatchObject({ answering: ['Bob'], started: { branch: expect.any(String), startBranch: expect.any(String) } });
  expect((await ask('all', 'all')).body).toMatchObject({ answering: ['Ann', 'Bob'] });
  expect((await ask('Ann', 'one')).body.answering).toEqual(['Ann']);
  // Without a planner that can work, someone else answers.
  rooms.setAgentStatus(bob, 'paused', 'Paused by you');
  expect((await ask('all', 'one')).body.answering).toEqual(['Ann']);

  // A folder that can't be opened refuses the message, so nothing waits unanswered.
  const plain = (await api('POST', '/api/rooms', { name: 'Plain', projectPath: tempDir() })).body.room.id;
  rooms.addAgent({ roomId: plain, name: 'Ann', platform: 'fake', roles: ['planner'], mode: 'hub' });
  expect((await api('POST', `/api/rooms/${plain}/messages`, { to: 'all', text: 'hi', ask: 'one' })).status).toBeGreaterThanOrEqual(400);
  expect((await api('GET', `/api/rooms/${plain}`)).body.messages).toEqual([]);
});

test('owner runs a room over HTTP', async () => {
  const { api, auth, ctx, messages, rooms, tasks } = await testServer();
  const created = await api('POST', '/api/rooms', { name: 'Blog', projectPath: tempDir() });
  expect(created).toMatchObject({ status: 201, body: { room: { name: 'Blog', goal: '' } } });
  const path = `/api/rooms/${created.body.room.id}`;

  const task = await api('POST', `${path}/tasks`, { title: 'Posts', detail: 'List them' });
  expect(task).toMatchObject({ status: 201, body: { task: { title: 'Posts', createdBy: 'user', status: 'open' } } });
  const agent = { name: 'pat', platform: 'opencode', roles: ['planner', 'reviewer'], mode: 'joined' };
  const added = await api('POST', `${path}/agents`, agent);
  expect(added).toMatchObject({ status: 201, body: { agent } });
  const { agent: { id: agentId }, join: { sessionFile } } = added.body;
  const { token } = JSON.parse(readFileSync(sessionFile, 'utf8'));
  expect(JSON.stringify(added.body)).not.toContain(token);
  expect(auth.identify(`Bearer ${token}`)).toEqual({ kind: 'agent', agentId, roomId: created.body.room.id });
  // It gets work once it has called.
  expect(messages.pending(agentId)).toEqual([]);
  rooms.seen(agentId);
  tasks.route(created.body.room.id);
  expect(messages.pending(agentId)).toMatchObject([{ from: 'hub', taskId: task.body.task.id, direct: true }]);
  expect(await api('POST', `${path}/agents`, agent)).toMatchObject({ status: 409, body: { error: 'conflict' } });

  expect(await api('POST', `${path}/messages`, { to: 'PAT', text: 'Hello' })).toMatchObject({
    status: 201, body: { message: { from: 'user', to: agentId, text: 'Hello' } },
  });
  expect((await api('POST', `${path}/goal`, { goal: 'Show posts' })).body.room.goal).toBe('Show posts');
  expect((await api('POST', `${path}/pause`)).body.room.pausedReason).toBe('Paused by you');
  expect((await api('POST', `${path}/pause`, { reason: 'Lunch' })).body.room.pausedReason).toBe('Lunch');
  expect((await api('POST', `${path}/resume`)).body.room.pausedReason).toBeNull();
  tasks.block(agentId, task.body.task.id, tasks.claim(agentId, task.body.task.id).lease, 'Which posts?');
  expect((await api('POST', `/api/tasks/${task.body.task.id}/reopen`)).body.task.status).toBe('open');

  const { status, body } = await api('GET', path);
  expect(status).toBe(200);
  expect(body).toMatchObject({ room: { goal: 'Show posts' }, agents: [{ name: 'pat' }], tasks: [{ status: 'open' }] });
  const stored = ctx.events.after(created.body.room.id, 0, 1000);
  expect(body.messages).toEqual(stored.filter((event) => event.type === 'message.created').map((event) => event.data.message));
  expect(body.seq).toBe(stored.at(-1)?.seq);
  expect(JSON.stringify([body, stored])).not.toContain(token);
  expect((await api('GET', '/api/rooms')).body.rooms.map((room: { name: string }) => room.name)).toEqual(['Shop', 'Blog']);
});

test('owner sets levels and models, and assigns a stage', async () => {
  const { api, room, rooms, tasks, messages } = await testServer();
  const agent = { platform: 'fake', roles: ['planner'], mode: 'joined' };
  const add = async (name: string, more: object) => (await api('POST', `/api/rooms/${room}/agents`, { ...agent, name, ...more })).body.agent;
  const big = await add('big', { model: 'opus', effort: 'auto', level: 'strong' });
  const small = await add('small', { level: 'light' });
  expect([big, small]).toMatchObject([{ model: 'opus', effort: 'auto', level: 'strong' }, { model: null, effort: null, level: 'light' }]);
  // Joined agents are away until their first call.
  for (const { id } of [big, small]) rooms.seen(id);
  const { task } = (await api('POST', `/api/rooms/${room}/tasks`, { title: 'Cart', detail: 'x', size: 'major' })).body;
  expect(task).toMatchObject({ size: 'major', assignedTo: big.id });
  expect(await api('POST', `/api/tasks/${task.id}/assign`, { agentId: small.id })).toMatchObject({
    status: 200, body: { task: { assignedTo: small.id, assignedByOwner: true } },
  });
  expect(messages.pending(small.id)).toMatchObject([{ taskId: task.id, direct: true }]);

  // An agent whose model nobody chose gets one per task; a named model brings its level.
  const own = (await api('POST', `/api/rooms/${room}/agents`, { name: 'own', platform: 'claude', roles: ['builder'], mode: 'hub' })).body.agent;
  expect(own).toMatchObject({ model: 'auto', level: 'strong' });
  expect((await api('POST', `/api/agents/${own.id}`, { model: 'haiku' })).body.agent).toMatchObject({ model: 'haiku', level: 'light' });
  expect((await api('POST', `/api/agents/${own.id}`, { model: null })).body.agent).toMatchObject({ model: null, level: 'light' });
  expect((await api('POST', `/api/agents/${small.id}`, { model: 'auto' })).status).toBe(400);

  // A new level can move work that nobody assigned by hand.
  const other = tasks.create({ roomId: room, title: 'Other', detail: 'x', createdBy: 'user' }).id;
  expect(await api('POST', `/api/agents/${big.id}`, { level: 'light', model: null })).toMatchObject({
    status: 200, body: { agent: { level: 'light', model: null, effort: 'auto' } },
  });
  await api('POST', `/api/agents/${small.id}`, { level: 'strong' });
  expect(tasks.get(other).assignedTo).toBe(small.id);

  for (const [path, body, status] of [
    [`agents/${big.id}`, {}, 400], [`agents/${big.id}`, { level: 'huge' }, 400], [`agents/${big.id}`, { name: 'x' }, 400],
    ['agents/missing', { level: 'light' }, 404], [`tasks/${task.id}/assign`, {}, 400], ['tasks/missing/assign', { agentId: big.id }, 404],
    [`tasks/${task.id}/assign`, { agentId: 'missing' }, 404],
  ] as const) {
    expect((await api('POST', `/api/${path}`, body)).status, path).toBe(status);
  }
});

test('owner reads the shared notes and usage limits', async () => {
  const { api, room, addAgent, notes, usage, rooms, ctx } = await testServer();
  const { id: by, token } = addAgent('bo', ['builder']);
  const note = notes.add({ roomId: room, by, file: 'risks', title: 'Totals', text: '## As written' });
  const path = `/api/rooms/${room}`;
  expect(await api('GET', `${path}/notes/risks`)).toEqual({ status: 200, body: { notes: [note], problem: null } });
  expect(await api('GET', `${path}/notes/other`)).toMatchObject({ status: 400, body: { error: 'invalid' } });
  expect((await api('GET', '/api/rooms/missing/notes/risks')).status).toBe(404);
  expect((await api('GET', `${path}/notes/risks`, undefined, token)).status).toBe(403);
  rmSync(rooms.get(room).projectPath, { recursive: true });
  notes.add({ roomId: room, by, file: 'risks', title: 'More', text: 'x' });
  expect((await api('GET', `${path}/notes/risks`)).body).toMatchObject({ notes: [{}, { title: 'More' }], problem: expect.stringContaining('is missing') });

  const nothing = { agentId: by, platform: 'fake', limits: null, contextUsed: null, contextSize: null, cost: null };
  expect((await api('GET', path)).body.usage).toEqual([nothing]);
  const limit = { label: '5 hours', usedPercent: 40, resetsAt: ctx.clock.now + 1 };
  usage.record('fake', { limits: [limit] });
  expect((await api('GET', path)).body.usage).toEqual([{ ...nothing, limits: [{ ...limit, reportedAt: ctx.clock.now }] }]);
});

test('websocket takes the token as a subprotocol and never sends it back', async () => {
  const { url, auth, room, ctx } = await testServer();
  const { socket, count } = listen(url, auth.uiToken(), room);
  expect(await count(1)).toEqual(ctx.events.after(room, 0, 10));
  expect(socket.protocol).toBe('agent-hub');

  const protocols = [`agent-hub.token.${auth.uiToken()}`, `agent-hub.token.${auth.uiToken()}, agent-hub`];
  for (const protocol of protocols) {
    const reply = await send(`${url}/ws?room=${room}`, { headers: { ...handshake, 'sec-websocket-protocol': protocol } });
    expect(reply.status).toBe(101);
    expect(JSON.stringify(reply.headers)).not.toContain(auth.uiToken());
  }
});

test('websocket handshake is refused before it connects', async () => {
  const { url, auth, room, addAgent } = await testServer();
  const connect = async (query: string, headers: Record<string, string>) =>
    (await send(`${url}/ws${query}`, { headers: { ...handshake, ...headers } })).status;
  const ui = { authorization: `Bearer ${auth.uiToken()}` };
  expect(await connect(`?room=${room}`, {})).toBe(401);
  expect(await connect(`?room=${room}&token=${auth.uiToken()}`, {})).toBe(401);
  expect(await connect(`?room=${room}`, { 'sec-websocket-protocol': 'agent-hub, agent-hub.token.wrong' })).toBe(401);
  expect(await connect(`?room=${room}`, { authorization: `Bearer ${addAgent('bo', ['builder']).token}` })).toBe(403);
  expect(await connect('?room=missing', ui)).toBe(404);
  for (const query of ['', `?room=${room}&after=-1`, `?room=${room}&after=x`, `?room=${room}&after=`, `?room=${room}&room=${room}`]) {
    expect(await connect(query, ui), query).toBe(400);
  }
  expect(await connect(`?room=${room}&after=0`, ui)).toBe(101);
});

test('websocket sends stored events, then live ones, in order and once each', async () => {
  const { url, auth, room, ctx, rooms } = await testServer();
  const other = rooms.create({ name: 'Other', projectPath: 'C:\\other', goal: '' }).id;
  const append = (count: number) =>
    ctx.db.tx(() => {
      for (let n = 0; n < count; n++) {
        ctx.events.append(room, 'turn.updated', { n });
        ctx.events.append(other, 'turn.updated', { n });
      }
    });
  append(350);
  const { socket, count, received } = listen(url, auth.uiToken(), room);
  // Lands while stored pages are still being sent.
  let more = 5;
  socket.addEventListener('message', () => {
    if (more-- > 0) append(30);
  });
  await count(1 + 350 + 150);
  append(1);
  await count(1 + 350 + 150 + 1);
  expect(received).toEqual(ctx.events.after(room, 0, 10_000));
});

test('websocket client reconnecting with after= misses nothing', async () => {
  const { url, auth, room, ctx } = await testServer();
  const append = () => ctx.events.append(room, 'turn.updated', {});
  append();
  const first = listen(url, auth.uiToken(), room);
  await first.count(2);
  append();
  const last = (await first.count(3)).at(-1);
  first.socket.close();
  await first.closed;
  append();
  append();
  const second = listen(url, auth.uiToken(), room, last?.seq);
  await second.count(2);
  append();
  await second.count(3);
  expect([...first.received, ...second.received]).toEqual(ctx.events.after(room, 0, 100));
});

test('client that stops reading is cut off, and the others carry on', async () => {
  const { app, url, auth, room, ctx } = await testServer();
  const good = listen(url, auth.uiToken(), room);
  await good.count(1);
  const stuck = request(`${url}/ws?room=${room}`, { headers: { ...handshake, authorization: `Bearer ${auth.uiToken()}` } });
  stuck.end();
  const [, socket] = (await once(stuck, 'upgrade')) as [IncomingMessage, Socket];
  socket.on('error', () => {});
  onTestFinished(() => void socket.destroy());
  socket.pause();

  const text = 'x'.repeat(100 * 1024);
  const append = (count: number, data: object) =>
    ctx.db.tx(() => {
      for (let n = 0; n < count; n++) ctx.events.append(room, 'turn.updated', { ...data });
    });
  // More than the connection can hold, so the rest waits for a reader that never comes.
  append(200, { text });
  await good.count(201);
  // A burst alone cuts nobody off.
  append(2000, {});
  await good.count(2201);
  // Only one page of 100 waits in memory; the other 10 MB stays in the database.
  const buffered = [...app.websocketServer.clients].map((client) => client.bufferedAmount);
  expect(Math.max(...buffered)).toBeLessThan(11 * 1024 * 1024);
  expect(Math.max(...buffered)).toBeGreaterThan(1024 * 1024);
  ctx.clock.now += 10_001;
  append(1, {});
  await good.count(2202);
  // Reading again shows how the hub ended it: with a close frame, or by dropping the connection.
  socket.resume();
  await once(socket, 'close');
  append(1, {});
  expect((await good.count(2203)).map((event) => event.seq)).toEqual(ctx.events.after(room, 0, 5000).map((event) => event.seq));
});

test('client leaving during replay is forgotten', async () => {
  const { url, auth, room, ctx } = await testServer();
  ctx.db.tx(() => {
    for (let n = 0; n < 1000; n++) ctx.events.append(room, 'turn.updated', { text: 'x'.repeat(10_000) });
  });
  const log = vi.spyOn(console, 'error');
  onTestFinished(() => log.mockRestore());
  const subscribe = vi.spyOn(ctx.events, 'subscribe');
  const { socket, count, closed, received } = listen(url, auth.uiToken(), room);
  await count(1);
  socket.close();
  await closed;
  expect(received.length).toBeLessThan(1001);
  expect(subscribe).toHaveBeenCalledOnce();
  ctx.events.append(room, 'turn.updated', {});
  expect(log).not.toHaveBeenCalled();
});

test('closing the server ends open connections, even stuck ones', async () => {
  const { app, url, auth, room } = await testServer();
  const { count, closed } = listen(url, auth.uiToken(), room);
  await count(1);
  const unfinished = request(`${url}/api/rooms`, {
    method: 'POST',
    headers: { authorization: `Bearer ${auth.uiToken()}`, 'content-type': 'application/json', 'content-length': '100' },
  });
  const dropped = once(unfinished, 'error');
  const arrived = once(app.server, 'request');
  unfinished.write('{');
  await arrived;
  await app.close();
  expect(await closed).toEqual({ code: 1001, reason: 'The hub is closing.' });
  await dropped;
});

const main = fileURLToPath(new URL('../src/server/main.ts', import.meta.url));

test('second hub exits naming the port and leaves the first running', async () => {
  const hub = await startHub({ port: 0, dataDir: tempDir() });
  onTestFinished(() => hub.close());
  const { port } = new URL(hub.url);
  const dataDir = join(tempDir(), 'never made');
  const second = spawn(process.execPath, [main], { env: { ...process.env, AGENT_HUB_PORT: port, AGENT_HUB_DATA: dataDir } });
  let output = '';
  second.stdout.on('data', (chunk) => (output += chunk));
  second.stderr.on('data', (chunk) => (output += chunk));
  const [code] = await once(second, 'close');
  expect(code).toBe(1);
  expect(output).toContain(`Port ${port} is already in use`);
  expect(output).not.toMatch(/\n\s+at /);
  // It gave up before touching any data.
  expect(existsSync(dataDir)).toBe(false);
  expect((await send(`${hub.url}/api/rooms`)).status).toBe(401);
});

test('hub frees expired tasks and finishes notes on a timer, and closes for a restart', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => void vi.useRealTimers());
  const dataDir = tempDir();
  const hub = await startHub({ port: 0, dataDir });
  const db = openDb(join(dataDir, 'hub.db'));
  onTestFinished(() => db.close());
  db.sql.exec(`
    INSERT INTO rooms (id, name, project_path, goal, created_at) VALUES ('r', 'r', 'C:', '', 0);
    INSERT INTO agents (id, room_id, name, platform, roles, mode, created_at) VALUES ('a', 'r', 'a', 'fake', '["planner"]', 'hub', 0);
    INSERT INTO tasks (id, room_id, title, detail, status, lease, holder_id, lease_expires_at, created_by, created_at, updated_at)
      VALUES ('t', 'r', 't', 'd', 'planning', 1, 'a', 1, 'user', 0, 0);
  `);
  const status = () => db.sql.prepare('SELECT status FROM tasks').get()?.status;
  vi.advanceTimersByTime(29_000);
  expect(status()).toBe('planning');
  vi.advanceTimersByTime(1000);
  expect(status()).toBe('open');

  // The same timer finishes notes and forgets old figures.
  db.sql.exec(`
    INSERT INTO usage (platform, label, used_percent, resets_at, reported_at) VALUES ('fake', 'Week', 50, 1, 1);
    INSERT INTO notes (id, room_id, project_path, file, agent_id, agent_name, agent_roles, title, text, created_at)
      VALUES ('n1', 'r', 'key', 'risks', 'a', 'a', '["planner"]', 'Late', 'x', 0);
  `);
  const project = tempProject();
  db.sql.prepare('UPDATE rooms SET project_path = ?').run(project);
  const saved = () => readFileSync(join(project, '.hub', 'risks.md'), 'utf8');
  vi.advanceTimersByTime(30_000);
  expect(saved()).toContain('**Late**');
  expect(db.sql.prepare('SELECT count(*) AS n FROM usage').get()?.n).toBe(0);

  await hub.close();
  // As if the hub had died before writing this one.
  db.sql.exec("UPDATE notes SET id = 'n2', title = 'Later', in_file = 0");
  const port = Number(new URL(hub.url).port);
  const again = await startHub({ port, dataDir });
  expect(again.url).toBe(hub.url);
  expect(saved()).toContain('**Later**');
  await again.close();
});
