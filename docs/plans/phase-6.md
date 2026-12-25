# Phase 6: Antigravity and sessions you open

### Task 1, parallel: Antigravity adapter
**Files:** `src/server/adapters/antigravity.ts` and test. Same test list as the Claude adapter, plus:
- [ ] `workspace config is written with the token and never appears in git status`
- [ ] `existing .agents/mcp_config.json entries are kept`

### Task 2, parallel: connect a session
**Files:** `src/server/join.ts`, the `/connect` command, `src/web/Connect.tsx`, tests
- [ ] `command for each platform works when pasted into PowerShell`, including a path with spaces
- [ ] `command shows a token file path, never the token`
- [ ] `disconnecting a session revokes its token`

### Task 3: joined sessions
- [ ] `no hub call for 2 minutes shows the session as away`
- [ ] `message to a joined session shows "Waiting for you to prompt it"`
- [ ] `silent session's lease expires and the task reopens`

### Task 4: live check
- [ ] All three platforms work in one room, and one joined session completes a task.
