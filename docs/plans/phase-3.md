# Phase 3: one folder with turns, and the shared terminal

Rules are in `docs/coordination.md`.

### Task 1, parallel: folder turn and commits
**Files:** `src/server/{git,folder}.ts`, `tests/folder.test.ts` (real temporary repos)
**Produces:** `createFolder(ctx): { open(roomId); take(agentId, taskId): { turn } | { waitingFor }; end(turn, summary): { commit? }; holder(roomId); diff(taskId); merge(roomId): { ok, reason? } }`

- [x] `two agents taking the turn: exactly one gets it, the other is queued`
- [x] `older turn number cannot commit`
- [x] `turn.json matches the database, and editing it changes nothing`
- [x] `reader never sees a half-written turn.json`
- [x] `each commit names its agent as author`
- [x] `expired turn stops the agent, then saves its unfinished work`
- [x] `change made between turns pauses the room and is not committed`
- [x] `room will not start in a dirty checkout, and touches nothing`
- [x] `second active room in the same folder is refused`
- [x] `path with spaces works` and `repo with no commits gives a clear message`
- [x] `.env is never committed`, also when nested or force-added by the agent
- [x] `repo hook does not run on a hub commit`
- [x] `merge conflict leaves the checkout unchanged`

### Task 2, parallel: command policy and terminal
**Files:** `src/server/{policy,terminal}.ts` and tests
**Produces:** `classify(command, allowed: string[]): { run: 'now' | 'ask'; argv?: string[]; reason }`; `createTerminal(ctx): { start(run); read(runId, from); write(runId, text); stop(runId) }`

- [x] `safe list runs now`: each command in the design
- [x] `needs approval`: `git diff --output=x`, `git log --ext-diff`, `git -c core.pager=x log`, `npm test & del x`, `npm test\nwhoami`, `npm run test:all`, `npm install`, `NPM TEST -- %PATH%`, an empty command
- [x] `always-allowed command matches exactly and only in its project`
- [x] `exit code and output are recorded`
- [x] `stop ends the whole process tree`
- [x] `output is capped at 5 MB and the command keeps running`
- [x] `hub tokens are absent from the command environment`

### Task 3: approvals and tools
**Files:** `src/server/approvals.ts`, additions to `mcp.ts` and `http.ts`, tests
**Produces:** MCP `hub_run_command`, `hub_read_run`, `hub_stop_run`, and `hub_submit_work` making a commit; `POST /api/approvals/:id`, `POST /api/runs/:id/{input,stop}`, `POST /api/rooms/:id/merge`

- [x] `approved command runs the exact text shown`
- [x] `denied command never starts`
- [x] `command that can change files needs the turn; read-only git does not`
- [x] `approved command waits until the folder is free`
- [x] `approving twice runs once`
- [x] `slow approval returns awaiting_approval, then wakes the agent with the result`
- [x] `agent token cannot approve, merge or type into a run`
