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
- `Ctx = { db, events, now, newId }` in `rooms.ts`, used by every later module; `HubError` with a `code` in `src/shared/types.ts`
- `createRooms(ctx): { create({ name, projectPath, goal }): Room; get(roomId): Room; setPaused(roomId, reason | null): Room; addAgent({ roomId, name, platform, role, mode: 'hub' | 'joined' }): Agent; agent(agentId): Agent; agents(roomId): Agent[]; agentByName(roomId, name): Agent }`. `platform` is any id of 1 to 40 lowercase letters, digits and hyphens
- `createMessages(ctx): { send({ roomId, from, to, text, taskId? }): Message; pending(agentId): PendingMessage[]; ack(agentId, throughId): void }`. `PendingMessage` adds `direct`; only direct messages wake an agent

**Tests**
- [x] `unacknowledged message survives restart`: close and reopen the database file
- [x] `ack removes only messages up to that id`
- [x] `broadcast reaches everyone but the sender`
- [x] `agent cannot message another room`
- [x] `message over 32 KB is refused with a clear error`

### Task 4: tasks and leases
**Files:** `src/server/tasks.ts`, `tests/tasks.test.ts`
**Produces:** `createTasks(ctx): { create({ roomId, title, detail, role?, dependsOn?, createdBy }): Task; get(taskId): Task; list(roomId): Task[]; claim(agentId, taskId): { lease }; renew(agentId): void; submit(agentId, taskId, lease, { commit, summary }): Task; finishCheck(agentId, taskId, lease, verdict, notes): Task; block(agentId, taskId, lease, reason): Task; reopen(taskId): Task; expire(): string[] }`, following the table in `protocol.md`

**Tests**
- [x] `two agents claiming one task: exactly one wins`
- [x] `stale lease is rejected`: A claims, 10 minutes pass, B claims with lease 2, A submits with lease 1 and is refused
- [x] `every transition missing from the table is refused`
- [x] `task with unfinished dependency cannot be claimed`
- [x] `requested changes reopen the task and message the builder`
- [x] `dependency that is missing or in another room is refused`. Replaces `dependency cycle is refused`: a task can depend only on tasks that already exist, and dependencies can't be edited, so a cycle can't be made

> Changed 2026-12-26, built with Task 5: planner stage, several roles per agent, no `role` on tasks. `docs/protocol.md` is current; the Task 3 and 4 signatures above are not.

### Task 5: server and MCP
**Files:** `src/server/{http,mcp,main}.ts`, `tests/{http,mcp}.test.ts`
**Consumes:** everything above
**Produces:** `buildServer(ctx): FastifyInstance` with `POST /mcp` (stateless), `GET /api/rooms/:id`, `POST /api/rooms`, `POST /api/rooms/:id/{agents,messages,tasks,pause,resume}`, `GET /ws?room=&after=`. The MCP tools for rooms, messages and tasks.

**Tests**
- [x] `agent holding a task cannot claim another`
- [x] `stage nobody can take is reported to the owner once`
- [x] `resuming resets the turn and no-progress counts`
- [x] `owner changes the goal`
- [x] `agent token cannot use /api`
- [x] `foreign Origin is refused` and `foreign Host is refused`
- [x] `real MCP client completes create, claim, submit, review and test`
- [x] `check_inbox waits, then returns when a message arrives`
- [x] `websocket client reconnecting with after= misses nothing`
- [x] `second hub exits naming port 4777 and leaves the first running`

Until Phase 3, `hub_submit_work` takes a `commit` hash from the agent. After that the hub makes the commit.
