# Phase 3: worktrees and shared terminal

### Task 1, parallel: worktrees
**Files:** `src/server/{git,worktrees}.ts`, `tests/worktrees.test.ts` (real temporary repos)
**Produces:** `createWorktrees(ctx): { ensure(agentId): path; checkoutForCheck(agentId, commit); commitWork(agentId, taskId, summary): commit; diffSummary(taskId); merge(taskId): { ok, reason? }; remove(agentId) }`

- [ ] `path with spaces works`
- [ ] `repo with no commits gives a clear message`
- [ ] `submit commits to hub/<room>/<task>`
- [ ] `.env is never committed`, also when nested or force-added by the agent
- [ ] `repo hook does not run on a hub commit`
- [ ] `dirty checkout blocks merge` and `conflict leaves the checkout unchanged`
- [ ] `submit with no changes is refused`

### Task 2, parallel: command policy and terminal
**Files:** `src/server/{policy,terminal}.ts` and tests
**Produces:** `classify(command, allowed: string[]): { run: 'now' | 'ask'; argv?: string[]; reason }`; `createTerminal(ctx): { start(run); read(runId, from); write(runId, text); stop(runId) }`

- [ ] `safe list runs now`: each command in the design
- [ ] `needs approval`: `git diff --output=x`, `git log --ext-diff`, `git -c core.pager=x log`, `npm test & del x`, `npm test\nwhoami`, `npm run test:all`, `npm install`, `NPM TEST -- %PATH%`, an empty command
- [ ] `always-allowed command matches exactly and only in its project`
- [ ] `exit code and output are recorded`
- [ ] `stop ends the whole process tree`
- [ ] `output is capped at 5 MB and the command keeps running`
- [ ] `hub tokens are absent from the command environment`

### Task 3: approvals and tools
**Files:** `src/server/approvals.ts`, additions to `mcp.ts` and `http.ts`, tests
**Produces:** MCP `hub_run_command`, `hub_read_run`, `hub_stop_run`, and `hub_submit_work` making a commit; `POST /api/approvals/:id`, `POST /api/runs/:id/{input,stop}`, `POST /api/tasks/:id/merge`

- [ ] `approved command runs the exact text shown`
- [ ] `denied command never starts`
- [ ] `approving twice runs once`
- [ ] `slow approval returns awaiting_approval, then wakes the agent with the result`
- [ ] `agent token cannot approve, merge or type into a run`
