# Test list

Owner's rule from 2026-12-26: don't run the tests after every change. Collect what needs checking here, merge similar checks, and run them all together after a major change.

- **Every commit:** `npm run build` only. The log says "tests not run" when they weren't.
- **After a major change** (a finished phase, or parts being connected): everything under "Next run", then the full `npm test`. Fix what fails, then run it again.
- New work still comes with automated tests. One test covers similar cases, usually as a table.

## Next run: when tasks, notes, turns, scheduler and terminal are connected

| Check | Covers |
|---|---|
| Full `npm test` on a clean copy | Everything automated, including the renamed text in `tests/files.test.ts` |
| One task from plan to done with fake agents | Routing, folder turns, commits, notes, usage and wake-ups together |
| Routing: two builders and a stage unclaimed for 5 minutes; the only strong builder at its limit with major work waiting; your assignment to a weaker agent kept over a restart; a task split, sent back to the planner and split again | Moves once, one message, assigned after the reset, no duplicate parts |
| Agent check through the API and scheduler: check, confirm, start; close the hub during a check; change a definition before confirming | Labels are enforced, nothing left behind |
| Stop the hub in the middle of that task and restart | Leases, unfinished turns, notes and commits recover |
| One tampering run: an agent changes `.hub/`, `.git/config` and hooks during its turn | Codex can edit `.hub/`; hub commits must not start planted programs |
| Folder turns: two hubs on one database; a linked worktree, submodules and Git LFS; a large repository; another program holding `.git/index.lock`; the hub stopped while opening or closing a room | One holder, no lost work, clear refusals |
| Notes: stop the hub while it writes one; add some between turns; project folder read-only or on a disconnected drive | Nothing lost or doubled, no false outside change, and a slow drive doesn't stall the hub |
| Commands: one safe, one approved, one denied, one always allowed | Rules, approvals and terminal together, including a real `npm test` and `git status` |
| Commands with everything connected: approve after 45 seconds; the turn runs out during a command and with a dev server running; submit work while a command waits; agent token on the approve, stop, input and merge routes | The agent wakes and continues, nothing runs outside its turn, clear refusals |
| Terminal: stop the hub during a command; many commands in one session | Interrupted runs, leftover processes and handles |

## Live run: once, with real agents in a sample project

Uses the owner's limits, so each product gets as few turns as possible.

| Check | Covers |
|---|---|
| Claude, Codex and Antigravity finish one small task together | Hub tools, access with and without the turn, project rules being read, usage figures |
| One agent asks a helper a question | The answer comes back while the first keeps working |
| Each product continues its session with a different model | Resume and model choice |
| Antigravity: one full turn through the hub, then resumed without the turn and asked to edit a file | Sessions, and edit rights really ending with the turn |
| Antigravity without a model turn where possible: project paths with brackets or accents, a link out of the project, the same path on another drive, personal skills, hub tools not on its list | Its permission rules |
| Real output when signed out or out of quota, when it happens | Pausing with the right reason |
| OpenCode through ACP with a free model: hub tool call, resume after an idle stop, model choice, cancel, a permission request that shows its command, and nothing left running after the hub closes | The general agent connection |
| The agent check once per product, OpenCode included | Hub-controlled for the main three; OpenCode's request wording and whether a refusal ends its turn with an error; no folder or program left behind |
| Finding the built-in agents that are installed on this PC | Agent definitions |

## Before release

| Check | Covers |
|---|---|
| Web and terminal interfaces at narrow and wide sizes, then `ux-audit` | Both interfaces |
| Stop the hub during a turn, a claim and a command | Crash recovery |
