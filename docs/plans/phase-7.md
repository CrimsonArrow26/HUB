# Phase 7: web UI

First read `.ux-profile.md`. Name the page pattern (`page-patterns` skill) before writing any page. Install `lucide-react` for icons. Uses `src/client/` from Phase 6.

### Task 1: app shell
**Files:** `vite.config.ts`, `src/web/{main,App,Connect}.tsx`, `src/web/styles.css`; static serving and one-time sign-in link in `http.ts`
- [x] `sign-in link works once, then the token leaves the address bar`
- [x] Room list, new-room form, room page, disconnected state

### Task 2, parallel: room feed and task board
**Files:** `src/web/room/{Feed,Agents,TaskBoard}.tsx`
- [x] Messages, agent status, tasks by stage; pause, resume, stop, reopen, merge, limits
- [x] `agent text is shown as text, never as HTML`
- [ ] Add-agent page: installed agents first, then the registry; control label, data notice and install command shown

- [x] Agent model, effort and level can be changed; tasks show size, assigned agent and reason, and can be reassigned; first-time pass rate per size
- [x] Usage limits per agent with reset time and age; shared notes; turn holder and queue

### Task 3, parallel: terminal tabs and approvals
**Files:** `src/web/terminal/{TerminalTabs,Approvals}.tsx`
- [x] A pane for each working agent, in a grid that adapts to their number; one at a time at 375 px
- [x] Live output, typing and stop; approval card with agent, folder and exact command
- [x] `a command printing endlessly leaves the page responsive`

### Task 4: finish
- [ ] Check in a real browser at 375, 768 and 1280 px, by keyboard only, and with each empty, loading and error state
- [x] Run `ux-audit` and fix its findings
