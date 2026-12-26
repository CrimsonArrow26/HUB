import { randomBytes } from 'node:crypto';
import { createServer, type Server as NetServer } from 'node:net';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import websocket from '@fastify/websocket';
import fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { agentModes, AUTO_MODEL, HubError, levels, noteFiles, roles, sizes, type HubErrorCode, type Message } from '../shared/types.ts';
import type { Auth, Identity } from './auth.ts';
import { buildId } from './build.ts';
import { createMcp, parseInput, recipientId } from './mcp.ts';
import { createMessages } from './messages.ts';
import { createNotes } from './notes.ts';
import { AWAY, createRooms, type Ctx } from './rooms.ts';
import { createTasks } from './tasks.ts';
import type { Services } from './services.ts';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Needs no token: the web interface's own files, and the exchange of a sign-in code. */
    isPublic?: boolean;
  }
  interface FastifyRequest {
    /** Set before any route runs. */
    identity: Identity | null;
  }
}

export const VERSION = '0.1.0';
const ASK_USAGE_AFTER_MS = 30_000;
/** How long a sign-in link for the web interface works. */
const SIGN_IN_MS = 2 * 60_000;
/** Where `npm run build` puts the web interface. */
const WEB_DIR = fileURLToPath(new URL('../../dist/web', import.meta.url));
const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
};
const NOT_BUILT = '<!doctype html><title>Agent Hub</title><p>The web interface has not been built. Run "npm run build" in the Agent Hub folder, then start the hub again.</p>';

/** Room for the longest text the hub accepts, even when JSON escapes every character. */
const MAX_BODY_BYTES = 256 * 1024;
const RECENT_MESSAGES = 100;
const RECENT_OUTPUT = 100;
/** How long a request may hold up closing the hub. */
const CLOSE_TIMEOUT_MS = 1000;

/** A browser can't set headers on a WebSocket, so it offers the token as an extra subprotocol. */
const WS_PROTOCOL = 'agent-hub';
const WS_TOKEN_PREFIX = 'agent-hub.token.';

/** Events read from the database and sent at a time. */
const EVENT_PAGE = 100;
/** A client that takes longer than this to receive one page is cut off when more events arrive. */
const MAX_PAGE_MS = 10_000;

const statusCodes: Record<HubErrorCode, number> = {
  invalid: 400, forbidden: 403, not_found: 404, conflict: 409, stale_lease: 409,
};

const newRoom = z.strictObject({
  name: z.string().max(200),
  projectPath: z.string().refine(isAbsolute, 'Give the full path of the project folder.'),
  goal: z.string().default(''),
});
const modelSettings = { model: z.string().nullable().optional(), effort: z.string().nullable().optional(), level: z.enum(levels).optional() };
const newAgent = z.strictObject({
  name: z.string(), platform: z.string(), roles: z.array(z.enum(roles)), mode: z.enum(agentModes), ...modelSettings,
});
const agentChanges = z
  .strictObject(modelSettings)
  .refine((changes) => Object.keys(changes).length > 0, 'Give a model, an effort or a level.');
const assignment = z.strictObject({ agentId: z.string() });
const newMessage = z.strictObject({ to: z.string(), text: z.string(), taskId: z.string().optional(), ask: z.enum(['one', 'all']).optional() });
const newTask = z.strictObject({
  title: z.string(), detail: z.string(), size: z.enum(sizes).optional(), dependsOn: z.array(z.string()).optional(),
});
const newGoal = z.strictObject({ goal: z.string() });
const pause = z.strictObject({ reason: z.string().max(1000).default('Paused by you') });
const decision = z.strictObject({
  decision: z.enum(['approve', 'deny']), always: z.boolean().optional(), reason: z.string().max(1000).optional(),
});
const hookDecision = z.strictObject({ decision: z.enum(['keep', 'discard']), reason: z.string().max(1000).optional() });
const allowedCommand = z.strictObject({ command: z.string() });
const noteSettings = z.strictObject({ stayHere: z.boolean() });
const merge = z.strictObject({ evenIfUnfinished: z.boolean().optional() });
const keys = z.strictObject({ text: z.string().max(64 * 1024) });
const terminalSize = z.strictObject({ cols: z.int().min(1).max(1000), rows: z.int().min(1).max(1000) });
const outputQuery = z.object({ from: z.coerce.number().int().min(0).default(0) });
const productCheck = z.strictObject({ model: z.string().optional() });
const confirmation = z.strictObject({ seen: z.string() });
const noteFile = z.enum(noteFiles);
const signIn = z.strictObject({ code: z.string() });
const wsQuery = z.object({
  room: z.string(),
  after: z.string().regex(/^\d{1,15}$/, 'Give the number of the last event you received.').default('0').transform(Number),
});

type WithId = { Params: { id: string } };

/** Call `startServer` to listen, or `close` to stop. The caller closes the database. */
export function buildServer(ctx: Ctx & { auth: Auth }, services: Services, requestStop: () => void = () => {}): FastifyInstance {
  const { db, events, auth } = ctx;
  const { folder, approvals, scheduler, products, terminal, usage, joins } = services;
  const signInCodes = new Map<string, number>();
  const rooms = createRooms(ctx);
  const messages = createMessages(ctx);
  const tasks = createTasks(ctx);
  const notes = createNotes(ctx);
  const closing = new AbortController();
  const mcp = createMcp(ctx, closing.signal, services);
  const selectRecent = db.sql.prepare(`
    SELECT id, room_id AS roomId, sender AS "from", recipient AS "to", text, task_id AS taskId, created_at AS createdAt
    FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT ${RECENT_MESSAGES}
  `);
  const selectOutput = db.sql.prepare(`SELECT at, data FROM events WHERE room_id = ? AND type = 'turn.output' ORDER BY seq DESC LIMIT ${RECENT_OUTPUT}`);
  const selectWorking = db.sql.prepare("SELECT agent_id AS agentId, started_at AS startedAt FROM turns WHERE room_id = ? AND status = 'running'");
  const selectLastSeq = db.sql.prepare('SELECT coalesce(max(seq), 0) AS seq FROM events WHERE room_id = ?');

  // Fastify's own request log stays off: it could record tokens.
  const app = fastify({ bodyLimit: MAX_BODY_BYTES });
  // JSON only. Besides, a web page can send text/plain to another site without asking first.
  app.removeContentTypeParser('text/plain');
  app.decorateRequest('identity', null);

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HubError) {
      return reply.code(statusCodes[error.code]).send({ error: error.code, message: error.message });
    }
    const status = error instanceof Error && 'statusCode' in error ? Number(error.statusCode) : 500;
    if (status >= 400 && status < 500) return reply.code(status).send({ error: 'invalid', message: (error as Error).message });
    console.error('Request failed:', error);
    return reply.code(500).send({ error: 'internal', message: 'Something went wrong in the hub.' });
  });
  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send({ error: 'not_found', message: 'There is nothing at this address.' }),
  );

  app.register(websocket, {
    options: {
      // Never answer with the protocol that carries the token.
      handleProtocols: (offered: Set<string>) => (offered.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
      // Clients only listen.
      maxPayload: 1024,
      closeTimeout: CLOSE_TIMEOUT_MS,
    },
    preClose(done) {
      closing.abort();
      for (const client of app.websocketServer.clients) client.close(1001, 'The hub is closing.');
      setTimeout(() => app.server.closeAllConnections(), CLOSE_TIMEOUT_MS).unref();
      done();
    },
  });

  // Runs before the body is read, for every address, including unknown ones and WebSocket handshakes. It comes
  // after the plugin's own hook, without which the plugin leaves the connection of a refused handshake open.
  app.after(() => app.addHook('onRequest', async (request, reply) => {
    checkOrigin(request);
    const path = request.routeOptions.url;
    if (request.routeOptions.config.isPublic) return;
    request.identity = auth.identify(path === '/ws' ? webSocketToken(request) : request.headers.authorization);
    if (!request.identity) {
      const message = 'This request needs a valid token.';
      return reply.code(401).header('www-authenticate', 'Bearer').send({ error: 'unauthorized', message });
    }
    if ((request.identity.kind === 'agent') !== (path === '/mcp')) {
      throw new HubError('forbidden', 'This token does not work here. Agent tokens work only on /mcp, and the interface token everywhere else.');
    }
  }));

  // In a plugin of their own, because routes must come after the WebSocket plugin has loaded.
  app.register(async (app) => {
    app.post('/mcp', (request, reply) => {
      const { identity, raw, body } = request;
      if (identity?.kind !== 'agent') throw new Error('An agent route ran without an agent.');
      const { agentId } = identity;
      const { authorization } = request.headers;
      const isStillAllowed = () => {
        const current = auth.identify(authorization);
        return current?.kind === 'agent' && current.agentId === agentId;
      };
      reply.hijack();
      mcp.handle({ request: raw, response: reply.raw, body, agentId, isStillAllowed }).catch((error: unknown) => {
        console.error('MCP request failed:', error);
        reply.raw.destroy();
      });
    });
    // No sessions, so there is no stream to open with GET and nothing to end with DELETE.
    app.route({
      method: ['GET', 'DELETE'],
      url: '/mcp',
      handler: (_request, reply) =>
        reply.code(405).header('allow', 'POST').send({ error: 'invalid', message: 'Send MCP requests with POST.' }),
    });

    serveWeb(app);

    let stopping = false;
    // Read once, because the files can change while this hub runs.
    const build = buildId();
    app.get('/api/status', () => ({
      version: VERSION,
      build,
      stopping,
      rooms: rooms.list().map(({ id, name, projectPath, pausedReason }) => ({
        id, name, projectPath, pausedReason,
        working: rooms.agents(id).filter(({ status }) => status === 'working').map((agent) => agent.name),
        running: approvals.runs(id).filter(({ status }) => status === 'running').map(({ command }) => command),
      })),
    }));
    app.post('/api/stop', (_request, reply) => {
      stopping = true;
      reply.raw.once('finish', requestStop);
      return reply.code(202).send({ stopping: true });
    });
    /** A link that opens the web interface signed in. It works once, so a copy in the browser's history is harmless. */
    app.post('/api/sign-in-link', () => {
      const code = randomBytes(24).toString('base64url');
      signInCodes.set(code, ctx.now() + SIGN_IN_MS);
      return { path: `/#sign-in=${code}` };
    });
    app.post('/api/sign-in', { config: { isPublic: true } }, (request) => {
      const { code } = parseInput(signIn, request.body);
      const until = signInCodes.get(code);
      signInCodes.delete(code);
      for (const [known, end] of signInCodes) if (end < ctx.now()) signInCodes.delete(known);
      if (until === undefined || until < ctx.now()) throw new HubError('forbidden', 'This sign-in link was used already or is too old. Run "hub web" for a new one.');
      return { token: auth.uiToken() };
    });

    /** Asks the products for their limits now. Each question starts a program, so many requests share one. */
    let askedAt = -Infinity;
    let asking: ReturnType<typeof setTimeout> | undefined;
    app.addHook('onClose', () => clearTimeout(asking));
    app.post('/api/usage/refresh', (_request, reply) => {
      asking ??= setTimeout(() => {
        asking = undefined;
        askedAt = ctx.now();
        void usage.poll();
      }, Math.max(0, askedAt + ASK_USAGE_AFTER_MS - ctx.now()));
      return reply.code(202).send({ asking: true });
    });
    app.get('/api/rooms', () => ({ rooms: rooms.list() }));
    app.post('/api/rooms', (request, reply) => {
      const input = parseInput(newRoom, request.body);
      if (!statSync(input.projectPath, { throwIfNoEntry: false })?.isDirectory()) throw new HubError('invalid', `There is no folder at "${input.projectPath}".`);
      const room = rooms.create(input);
      return reply.code(201).send({ room });
    });
    app.get<WithId>('/api/rooms/:id', ({ params: { id } }) => ({
      room: rooms.get(id),
      agents: rooms.agents(id),
      tasks: tasks.list(id),
      messages: selectRecent.all(id).reverse() as Message[],
      usage: usage.list(id),
      folder: { isOpen: folder.isOpen(id), holder: folder.holder(id) ?? null, waiting: folder.waiting(id) },
      approvals: approvals.pending(id),
      hookChanges: folder.hookChanges(id),
      runs: approvals.runs(id),
      /** What agents wrote lately while working. */
      output: selectOutput.all(id).reverse().map((row) => ({ ...JSON.parse(String(row.data)), at: row.at })),
      workingSince: Object.fromEntries(selectWorking.all(id).map((row) => [row.agentId, row.startedAt])),
      /** Commands the owner always allows in this project. */
      allowed: approvals.allowed(id),
      /** Connect to /ws with this as `after` to hear everything that follows. */
      seq: Number(selectLastSeq.get(id)?.seq),
    }));
    app.get<{ Params: { id: string; file: string } }>('/api/rooms/:id/notes/:file', ({ params }) => {
      const file = parseInput(noteFile, params.file);
      /** `problem` says why the file is missing the latest notes. */
      return { notes: notes.list(params.id, file), problem: notes.problem(params.id, file) };
    });
    app.post<WithId>('/api/rooms/:id/agents', ({ params, body }, reply) => {
      const input = parseInput(newAgent, body);
      const added = db.tx(() => {
        const model = input.model === undefined && input.mode === 'hub' && products.choosesModel(input.platform) ? AUTO_MODEL : input.model;
        const { id, mode } = rooms.addAgent({ roomId: params.id, ...input, ...products.settle(input.platform, input.mode, { model, effort: input.effort, level: input.level }) });
        // Away until its first call. The hub gives the agents it starts a token itself.
        const join = mode === 'joined' ? joins.connect(id) : null;
        if (join) rooms.setAgentStatus(id, 'away', AWAY);
        tasks.route(params.id);
        return { agent: rooms.agent(id), join };
      });
      // Its limits should be on screen before it starts. Trouble is reported by the usage module.
      void usage.poll();
      return reply.code(201).send(added);
    });
    app.post<WithId>('/api/agents/:id', ({ params: { id }, body }) => {
      const changes = parseInput(agentChanges, body);
      return db.tx(() => {
        const { platform, mode } = rooms.agent(id);
        const agent = rooms.updateAgent(id, products.settle(platform, mode, changes));
        tasks.route(agent.roomId);
        return { agent };
      });
    });
    /** With `ask`, the message starts the room if needed, and one agent or all of them answer a message to everyone. */
    app.post<WithId>('/api/rooms/:id/messages', async ({ params: { id }, body }, reply) => {
      const { to, text, taskId, ask } = parseInput(newMessage, body);
      const recipient = recipientId(rooms, id, to);
      const hubAgents = () => rooms.agents(id).filter(({ mode, status }) => mode === 'hub' && status !== 'stopped');
      const isForHub = hubAgents().some((agent) => recipient === 'all' || agent.id === recipient);
      // First, so that a folder that can't be opened refuses the message instead of leaving it unanswered.
      const started = ask && isForHub && !folder.isOpen(id) ? await folder.open(id) : undefined;
      const sent = db.tx(() => {
        const able = hubAgents().filter(({ status, limitedUntil }) => (status === 'idle' || status === 'working') && limitedUntil === null);
        const one = ask === 'one' && recipient === 'all' ? tasks.speaker(id) : null;
        const answering = !ask ? [] : recipient !== 'all' ? able.filter((agent) => agent.id === recipient) : ask === 'all' ? able : one ? [one] : [];
        const wake = recipient === 'all' ? answering.map((agent) => agent.id) : [];
        return { message: messages.send({ roomId: id, from: 'user', to: recipient, text, taskId, wake }), answering: answering.map(({ name }) => name) };
      });
      return reply.code(201).send({ ...sent, ...(started && { started: { branch: started.branch, startBranch: started.startBranch } }) });
    });
    app.post<WithId>('/api/rooms/:id/tasks', ({ params: { id }, body }, reply) => {
      const task = tasks.create({ roomId: id, ...parseInput(newTask, body), createdBy: 'user' });
      return reply.code(201).send({ task });
    });
    app.post<WithId>('/api/rooms/:id/goal', ({ params: { id }, body }) => ({
      room: rooms.setGoal(id, parseInput(newGoal, body).goal),
    }));
    app.post<WithId>('/api/rooms/:id/pause', ({ params: { id }, body }) => ({
      room: rooms.setPaused(id, parseInput(pause, body ?? {}).reason),
    }));
    app.post<WithId>('/api/rooms/:id/resume', ({ params: { id } }) => ({ room: rooms.setPaused(id, null) }));
    /** Opens the project folder for this room's agents. Nothing starts before this. */
    app.post<WithId>('/api/rooms/:id/start', async ({ params: { id } }) => ({ folder: await folder.open(id) }));
    /** Ends the room's use of the folder and goes back to the branch the owner started from. */
    app.post<WithId>('/api/rooms/:id/close', async ({ params: { id } }) => folder.close(id));
    app.post<WithId>('/api/rooms/:id/keep', async ({ params: { id } }) => folder.keep(id));
    /** Whether the shared notes stay on this PC or are committed with the work. */
    app.get<WithId>('/api/rooms/:id/note-settings', async ({ params: { id } }) => ({ stayHere: await folder.notesStayHere(id) }));
    app.post<WithId>('/api/rooms/:id/note-settings', async ({ params: { id }, body }) => {
      await folder.setNotesStayHere(id, parseInput(noteSettings, body).stayHere);
      return { stayHere: await folder.notesStayHere(id) };
    });
    app.post<WithId>('/api/rooms/:id/merge', async ({ params: { id }, body }) => folder.merge(id, parseInput(merge, body ?? {})));
    app.post<WithId>('/api/rooms/:id/forget-command', ({ params: { id }, body }) => {
      approvals.forget(id, parseInput(allowedCommand, body).command);
      return { allowed: approvals.allowed(id) };
    });
    app.post<WithId>('/api/agents/:id/pause', async ({ params: { id }, body }) => {
      await scheduler.halt(id, 'paused', parseInput(pause, body ?? {}).reason);
      return { agent: rooms.agent(id) };
    });
    app.post<WithId>('/api/agents/:id/stop', async ({ params: { id } }) => {
      await scheduler.halt(id, 'stopped', 'Stopped by you');
      return { agent: rooms.agent(id) };
    });
    app.post<WithId>('/api/agents/:id/resume', ({ params: { id } }) => ({ agent: scheduler.resume(id) }));
    /** Stops it first, so its unfinished work is saved. If that fails, it stays. */
    app.post<WithId>('/api/agents/:id/remove', async ({ params: { id } }) => {
      if (rooms.agent(id).mode === 'joined') joins.disconnect(id);
      await scheduler.halt(id, 'stopped', 'Removed by you');
      return { agent: rooms.removeAgent(id) };
    });
    /** New setup steps for a session the owner opens. Those given before stop working. */
    app.post<WithId>('/api/agents/:id/connect', ({ params: { id } }) => {
      const { name, mode, status } = rooms.agent(id);
      if (mode !== 'joined') throw new HubError('invalid', `The hub starts ${name} itself, so there is nothing to connect.`);
      if (status === 'stopped') scheduler.resume(id);
      return { join: joins.connect(id), agent: rooms.agent(id) };
    });
    app.post<WithId>('/api/agents/:id/disconnect', async ({ params: { id } }) => {
      const { name, mode } = rooms.agent(id);
      if (mode !== 'joined') throw new HubError('invalid', `The hub starts ${name} itself. Stop it instead.`);
      // First, so it can't do anything more.
      joins.disconnect(id);
      await scheduler.halt(id, 'stopped', 'Disconnected by you');
      return { agent: rooms.agent(id) };
    });
    app.post<WithId>('/api/approvals/:id', ({ params: { id }, body }) => {
      const { decision: choice, ...options } = parseInput(decision, body);
      return { approval: approvals.decide(id, choice, options) };
    });
    app.post<WithId>('/api/hook-changes/:id', async ({ params: { id }, body }) => {
      const { decision: choice, reason } = parseInput(hookDecision, body);
      return { change: await folder.decideHookChange(id, choice, reason) };
    });
    /** Output with colours and control codes, for a terminal view. */
    app.get<WithId>('/api/runs/:id/output', ({ params: { id }, query }) => terminal.read(id, parseInput(outputQuery, query).from));
    app.post<WithId>('/api/runs/:id/input', ({ params: { id }, body }) => {
      approvals.input(id, parseInput(keys, body).text);
      return { ok: true };
    });
    app.post<WithId>('/api/runs/:id/size', ({ params: { id }, body }) => {
      const { cols, rows } = parseInput(terminalSize, body);
      terminal.resize(id, cols, rows);
      return { ok: true };
    });
    app.post<WithId>('/api/runs/:id/stop', async ({ params: { id } }) => ({ run: await approvals.stop('user', id) }));
    app.get<WithId>('/api/tasks/:id/diff', async ({ params: { id } }) => folder.diff(id));
    app.get('/api/products', async () => ({ products: await products.list(), problems: products.problems }));
    app.post<WithId>('/api/products/:id/check', ({ params: { id }, body }, reply) => {
      products.check(id, parseInput(productCheck, body ?? {}).model);
      return reply.code(202).send({ started: true });
    });
    app.post<WithId>('/api/products/:id/confirm', async ({ params: { id }, body }) => ({
      control: await products.confirm(id, parseInput(confirmation, body).seen),
    }));
    app.post<WithId>('/api/tasks/:id/reopen', ({ params: { id } }) => ({ task: tasks.reopen(id) }));
    app.post<WithId>('/api/tasks/:id/assign', ({ params: { id }, body }) => ({
      task: tasks.assign(id, parseInput(assignment, body).agentId),
    }));

    const readQuery = (request: FastifyRequest) => parseInput(wsQuery, request.query);
    app.get('/ws', {
      websocket: true,
      // Answers a bad request with a status code, before the connection becomes a WebSocket.
      preValidation: async (request) => void rooms.get(readQuery(request).room),
    }, (socket, request) => {
      const { room, after } = readQuery(request);
      streamEvents(ctx, socket, room, after);
    });
  });

  return app;
}

/** Serves the files of the web interface. They hold no data, so they need no token. */
function serveWeb(app: FastifyInstance): void {
  let files: string[];
  try {
    files = readdirSync(WEB_DIR, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  } catch {
    files = [];
  }
  const pages = new Map(files.map((file) => [file.slice(WEB_DIR.length).replaceAll('\\', '/').replace(/^\/index\.html$/, '/'), file]));
  const send = (path: string, type: string, content: Buffer | string) =>
    app.get(path, { config: { isPublic: true } }, (request, reply) =>
      reply.headers({
        'content-type': type,
        // File names change with their content, except the page itself.
        'cache-control': path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        // Nothing agents write may load or run anything. The terminal view needs inline styles.
        'content-security-policy': `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' ws://${request.headers.host}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      }).send(content));
  for (const [path, file] of pages) send(path, contentTypes[extname(file)] ?? 'application/octet-stream', readFileSync(file));
  if (!pages.has('/')) send('/', contentTypes['.html']!, NOT_BUILT);
}

/** Holds a port on this PC only, before anything else is opened. Port 0 picks a free one. */
export async function reservePort(port: number): Promise<NetServer> {
  // Not ready to answer yet, so hang up; the client can try again.
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server;
}

/** Starts answering requests on a port from `reservePort`. Returns the hub's address. */
export async function startServer(app: FastifyInstance, reserved: NetServer): Promise<string> {
  await app.ready();
  const listening = new Promise((resolve, reject) => {
    app.server.once('listening', resolve);
    app.server.once('error', reject);
  });
  // Takes over the open port, so no other program can get it in between.
  app.server.listen(reserved);
  await listening;
  return `http://127.0.0.1:${portOf(app.server)}`;
}

function portOf(server: NetServer): number {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The server is not listening on a port.');
  return address.port;
}

/** Stops web pages: they can reach this port, but can't hide where they come from. */
function checkOrigin(request: FastifyRequest): void {
  const { host, origin } = request.headers;
  const own = ['127.0.0.1', 'localhost'].map((name) => new URL(`http://${name}:${request.socket.localPort ?? 0}`));
  if (!own.some((url) => url.host === host)) throw new HubError('forbidden', 'Unknown Host header.');
  if (origin !== undefined && !own.some((url) => url.origin === origin)) {
    throw new HubError('forbidden', 'Requests from this origin are not allowed.');
  }
}

/** An `Authorization` value, taken from the subprotocols if the header is missing. */
function webSocketToken({ headers }: FastifyRequest): string | undefined {
  if (headers.authorization !== undefined) return headers.authorization;
  const offered = headers['sec-websocket-protocol']?.split(',').map((protocol) => protocol.trim());
  const token = offered?.find((protocol) => protocol.startsWith(WS_TOKEN_PREFIX))?.slice(WS_TOKEN_PREFIX.length);
  return token && `Bearer ${token}`;
}

/** The parts of a `ws` socket used here; that package has no types of its own. */
type Socket = {
  readyState: number;
  OPEN: number;
  send(data: string, done: (error?: Error) => void): void;
  close(code: number, reason: string): void;
  on(event: 'close', fn: () => void): void;
};

/**
 * Sends every event of a room after `after`, stored ones first. Live events are read from the database
 * like the rest; hearing about one only says there is more to read. So the order can't change, nothing
 * is missed or sent twice, and at most one page waits in memory.
 */
function streamEvents({ events, now }: Ctx, socket: Socket, roomId: string, after: number): void {
  let last = after;
  /** When the page on its way was sent, or null if there is none. */
  let sentAt: number | null = null;

  function sendNext(): void {
    if (sentAt !== null || socket.readyState !== socket.OPEN) return;
    const page = events.after(roomId, last, EVENT_PAGE);
    const end = page.at(-1);
    if (!end) return;
    sentAt = now();
    last = end.seq;
    for (const event of page) {
      socket.send(JSON.stringify(event), (error) => {
        if (error || event !== end) return;
        sentAt = null;
        try {
          sendNext();
        } catch (failure) {
          console.error('Reading events failed:', failure);
          socket.close(1011, 'Something went wrong in the hub.');
        }
      });
    }
  }

  const unsubscribe = events.subscribe((event) => {
    if (event.roomId !== roomId) return;
    if (sentAt !== null && now() - sentAt > MAX_PAGE_MS) {
      unsubscribe();
      socket.close(1013, 'Too far behind. Connect again with the last seq you received.');
      return;
    }
    sendNext();
  });
  socket.on('close', unsubscribe);
  sendNext();
}
