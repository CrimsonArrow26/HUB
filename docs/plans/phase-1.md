# Phase 1: core hub

One subagent per task, in order. Tests use temporary databases and an injected clock.

### Task 1: project, database, events
**Files:** `package.json`, `tsconfig.json`, `vitest.config.ts`, `src/shared/types.ts`, `src/server/{config,db,migrations,events}.ts`, `tests/{db,events}.test.ts`, `tests/helpers.ts`
**Produces**
- `loadConfig(env): Config` with `{ port: 4777, dataDir, codexPath? }`; `AGENT_HUB_DATA`, `AGENT_HUB_PORT` and `AGENT_HUB_CODEX` override
- `openDb(path): Db`; WAL mode, foreign keys on, versioned migrations
- `Db.tx<T>(fn: () => T): T`; a nested call joins the outer transaction, and a nested failure undoes only the nested work
- `Db.sql` for statements, `Db.afterCommit(fn)`, `Db.close()`
- `createEvents(db, now): { append(roomId, type, data): HubEvent; after(roomId, seq, limit): HubEvent[]; subscribe(fn): () => void }`

**Tests**
- [x] `migrations run twice without change`
- [x] `event rolls back with its transaction`: throw inside `tx`; `after()` returns `[]`
- [x] `subscribers hear an event only after commit`
- [x] `after(seq) returns later events in order`

### Task 2: identity
**Files:** `src/server/auth.ts`, `tests/auth.test.ts`
**Produces:** `createAuth(db, dataDir): { issueAgent(agentId): string; revoke(agentId): void; identify(header): Identity | null; uiToken(): string }`, with `Identity = { kind: 'ui' } | { kind: 'agent'; agentId; roomId }`. `header` is an `Authorization` value (`Bearer <token>`). The UI token is kept in `<dataDir>/ui-token`, never in the database

**Tests**
- [x] `database never contains a raw agent token`
- [x] `revoked, missing and malformed tokens identify nobody`
- [x] `UI token stays the same after a restart`

### Task 3: rooms and messages
**Files:** `src/server/{rooms,messages}.ts` and tests
**Produces**
- `createRooms(ctx): { create({ name, projectPath, goal }); addAgent({ roomId, name, platform, role, mode: 'hub' | 'joined' }); get(roomId); setPaused(roomId, reason | null) }`
- `createMessages(ctx): { send({ roomId, from, to, text, taskId? }); pending(agentId); ack(agentId, throughId) }`

**Tests**
- [ ] `unacknowledged message survives restart`: close and reopen the database file
- [ ] `ack removes only messages up to that id`
- [ ] `broadcast reaches everyone but the sender`
- [ ] `agent cannot message another room`
- [ ] `message over 32 KB is refused with a clear error`

### Task 4: tasks and leases
**Files:** `src/server/tasks.ts`, `tests/tasks.test.ts`
**Produces:** `createTasks(ctx): { create; claim(agentId, taskId): { lease }; renew(agentId); submit(agentId, taskId, lease, { commit, summary }); finishCheck(agentId, taskId, lease, verdict, notes); block; reopen; expire(): string[] }`, following the table in `protocol.md`

**Tests**
- [ ] `two agents claiming one task: exactly one wins`
- [ ] `stale lease is rejected`: A claims, 10 minutes pass, B claims with lease 2, A submits with lease 1 and is refused
- [ ] `every transition missing from the table is refused`
- [ ] `task with unfinished dependency cannot be claimed`
- [ ] `requested changes reopen the task and message the builder`
- [ ] `dependency cycle is refused`

### Task 5: server and MCP
**Files:** `src/server/{http,mcp,main}.ts`, `tests/{http,mcp}.test.ts`
**Consumes:** everything above
**Produces:** `buildServer(ctx): FastifyInstance` with `POST /mcp` (stateless), `GET /api/rooms/:id`, `POST /api/rooms`, `POST /api/rooms/:id/{agents,messages,tasks,pause,resume}`, `GET /ws?room=&after=`. The MCP tools for rooms, messages and tasks.

**Tests**
- [ ] `agent token cannot use /api`
- [ ] `foreign Origin is refused` and `foreign Host is refused`
- [ ] `real MCP client completes create, claim, submit, review and test`
- [ ] `check_inbox waits, then returns when a message arrives`
- [ ] `websocket client reconnecting with after= misses nothing`
- [ ] `second hub exits naming port 4777 and leaves the first running`
