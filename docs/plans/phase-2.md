# Phase 2: agents take turns

### Task 1: process runner and fake adapter
**Files:** `src/server/adapters/{types,process,fake}.ts`, `tests/process.test.ts`, `tests/fixtures/fake-agent.mjs`
**Produces**
- `runProcess({ file, args, cwd, env, stdin?, timeoutMs, signal?, onLine, secrets? }): Promise<{ code, stderrTail, timedOut, aborted }>`; `secrets` are hidden in lines, `stderrTail` and errors
- `stopTree(pid): Promise<void>`, `cleanEnv(base, extra?)`, `findProgram(name, env): string | null`, `redact(text, secrets)`
- `fakeAdapter(script?): FakeAdapter`, an `AgentAdapter` with `turns`, `started(number)`, `releases` and `accountUsage`

- [x] `timeout stops the whole process tree`: the fixture starts a child; both PIDs are gone
- [x] `JSON line split across chunks arrives whole`, including a split multi-byte character
- [x] `hub tokens are absent from the error text`
- [x] `arguments reach a program unchanged`, also through npm's `.cmd` shims
- [x] `other .cmd files never get arguments that could run a second command`
- [x] `a child holding the output open does not hang the run`
- [x] `a program planted in the working folder is not used`
- [x] `removes hub tokens and signs of a parent agent session`

The adapter interface is the one in `docs/protocol.md`. Nothing outside `adapters/` may mention a product name.

### Task 1b: routing
**Files:** `src/server/router.ts`, changes to `tasks.ts`, `rooms.ts`, `migrations.ts` and `mcp.ts`, `tests/router.test.ts`. Comes after Phase 1 Task 5 and before the scheduler. Rules are in `docs/routing.md`.
**Produces:** `pickAgent({ stage, task, agents, usage, now }): { agentId, reason } | { waitUntil?, reason }` and `nextTurn(queue): agentId`, both without side effects; agents gain `model`, `effort` and `level`; tasks gain `size`, `assignedTo` and `assignReason`

- [x] `level needed for every stage and size`, checked against the table
- [x] `major build goes to the strong agent, light build to the light one`
- [x] `strong agent at 80% is kept for major work`
- [x] `major work waits for the reset instead of going to a light agent`, and tells the owner when
- [x] `room without a strong agent uses its strongest and says so once`
- [x] `review prefers another company`
- [x] `only the assigned agent can claim, and an unclaimed stage moves on after 5 minutes`
- [x] `task sent back twice moves up one size`
- [x] `split plan creates ready parts in the right order`
- [x] `nobody waits for the turn more than three passes`
- [x] `helper question goes to a free light agent and never needs the turn`
- [x] `same input always gives the same choice and reason`

### Task 2: scheduler
**Files:** `src/server/scheduler.ts`, `src/server/prompt.ts`, `tests/scheduler.test.ts`
**Produces:** `createScheduler(ctx, options): { start, tick, poke, halt, resume, stopTurn, close }`; `buildPrompt({ agent, room, agents, messages, task?, canEdit, isReminder? }): { text, messageThrough }`

- [x] `broadcast wakes nobody`
- [x] `direct message wakes only its target`
- [x] `message during a turn starts exactly one more turn`
- [x] `failed turn keeps its messages pending`
- [x] `third failure marks agent failed`
- [x] `signed-out or out-of-quota agent pauses with the reason and no retry`
- [x] `41st turn pauses the room`
- [x] `seventh agent message without task progress pauses the room`
- [x] `live turn renews its lease`
- [x] `agent text is marked untrusted in the prompt and cannot close the marker`

### Task 2b: file reading tools
**Files:** `src/server/files.ts`, additions to `mcp.ts`, `tests/files.test.ts`. Needed because Codex can't read files once its shell is removed.
**Produces:** `createFiles(root: (agentId) => string): { list; read; search }`

- [x] `path outside the project folder is refused`: `..`, absolute, drive-relative, UNC, and a junction pointing out
- [x] `.env and hub config files are refused`
- [x] `large and binary files give a clear answer instead of their contents`
- [x] `an agent reads only its own room's project`

### Task 2c: shared notes
**Files:** `src/server/notes.ts`, additions to `mcp.ts` and `http.ts`, `tests/notes.test.ts`
**Produces:** `createNotes(ctx): { add({ roomId, by, file, title, text, taskId? }): Note; list(roomId, file) }`

- [x] `entry starts with the time, agent name and role`
- [x] `ten agents adding at once lose nothing`
- [x] `text cannot imitate another entry's heading`
- [x] `owner's hand edits stay, and an outside change is mentioned`
- [x] `submitted plan appears in plan.md, and finished steps in progress.md`
- [x] `.hub folder that is a junction to somewhere else is refused`

### Task 2d: usage limits
**Files:** `src/server/usage.ts`, `tests/usage.test.ts`
**Produces:** `createUsage(ctx, adapters): { record(platform, usage); list(roomId) }`

- [x] `agents of one product share a figure`
- [x] `agent without data shows as not reported, never as zero`
- [x] `90% warns once per window`
- [x] `agent at its limit pauses until the reset time, and its task is freed`

### Tasks 3 and 4, in parallel: Claude and Codex adapters
**Files:** `src/server/adapters/claude.ts` with its test; `src/server/adapters/codex.ts` with its test. Fixtures are event streams recorded in Phase 0. Commands come from `protocol.md`.

- [x] `first turn and resume build the expected arguments`
- [x] `recorded stream gives session id, text and success`
- [x] `error stream gives ok: false with a readable reason`
- [x] `sign-in and quota errors are recognised`
- [x] `read access starts the agent with no way to edit files`
- [x] `usage limits are read from recorded output`
- [x] Claude: `turn stops if the hub is not connected or an unrequested tool appears`
- [x] Claude: `is_error true with subtype success is a failure`
- [x] Claude: `unknown resume id starts a new session once`
- [x] Codex: `rejected edit on stderr appears as an error event`
- [x] Codex: `empty stdout with exit 1 reports the stderr reason`
- [x] Codex: `newest codex.exe is found again after its folder changes`

### Task 5: live check
- [ ] In a sample repo, Claude and Codex exchange messages and finish one small task. Record turns, time and problems in `progress.md`.
