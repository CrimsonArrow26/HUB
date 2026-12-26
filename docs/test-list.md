# Test list

Owner's rule from 2026-12-26: don't run the tests after every change. Collect what needs checking here, merge similar checks, and run them all together after a major change.

- **Every commit:** `npm run build` only. The log says "tests not run" when they weren't.
- **After a major change** (a finished phase, or parts being connected): everything under "Next run", then the full `npm test`. Fix what fails, then run it again.
- New work still comes with automated tests. One test covers similar cases, usually as a table.

## Next run: after the next major change

- `auto` with a major task (Claude on Opus), and with Codex.
- A request for changes typed as plain text, with the real agents: it should become tasks.

Run on 2026-12-26, after the quieter feed: full `npm test` (823 of 823), the web pages Activity, Agents and Add agent at 375 and 1280, and turns of the real Claude and Antigravity in the terminal.

Run on 2026-12-26, after removing agents and the model `auto`: full `npm test` (821 of 821), and a light docs task with the real Claude and Antigravity, planned by Sonnet and built by Gemini Helium up to a command that waited for approval.

Run on 2026-12-26, after the live dashboard: full `npm test` (816 of 816), and the dashboard at 120 by 36 while the real Claude and Antigravity answered `@all`, with the window left and chosen again.

Run on 2026-12-26, after the restart following an update: full `npm test` (812; one crash test ran out of time under load and passed alone), and a real earlier hub opened with the new `hub`.

Run on 2026-12-26, after plain messages get an answer: full `npm test` (809 of 809), and a question as plain text and one to `@all`, with the real Claude and Antigravity in a small project.

Run on 2026-12-26, after the question about trust: full `npm test` (806 of 806), and answering no, Ctrl+C and yes in the real program.

Run on 2026-12-26, after the fix for closing: full `npm test` (804 of 804), and closing the real program with `/quit`, `exit` and Ctrl+C.

Run on 2026-12-26, after formatted text: full `npm test` (803 of 803), the real program at 110 by 46 and 60 by 40, and the app window at 1280 and 375.

Run on 2026-12-26, after the dashboard: full `npm test` (799 of 799), and the real program at 120 by 34 and 70 by 24.

Run on 2026-12-26, after the command list: full `npm test` (797 of 797), and the real `hub` program in a terminal of 100 by 30.

Run on 2026-12-26, after the notes setting: full `npm test` (795 of 795), and the Settings page in Edge at 1280 and 375 pixels.

Run on 2026-12-26, after passing programs on: full `npm test` (793 of 793).

Run on 2026-12-26, after Git changes, leftovers and limits: full `npm test` (792 of 792), and `npm link` into a temporary folder.

Run on 2026-12-26, after hook approval: full `npm test` (783 of 783), and one hook proposed by the real Claude and kept in the browser.

Run on 2026-12-26, after crash recovery: full `npm test` (767 of 767), with a hub killed 20 times, and a final run with three real agents.

Run on 2026-12-26, after the interfaces: full `npm test` (758 of 758) with new tests for joined sessions, commands, reconnecting and sign-in; the web interface in Chrome.

| Check | Covers |
|---|---|
| Routing: two builders and a stage unclaimed for 5 minutes; the only strong builder at its limit with major work waiting; your assignment to a weaker agent kept over a restart; a task split, sent back to the planner and split again | Moves once, one message, assigned after the reset, no duplicate parts |
| Agent check through the API and scheduler: check, confirm, start; close the hub during a check; change a definition before confirming | Labels are enforced, nothing left behind |
| One tampering run: an agent changes `.hub/`, `.git/config` and hooks during its turn | Codex can edit `.hub/`; hub commits must not start planted programs |
| Folder turns: two hubs on one database; a linked worktree, submodules and Git LFS; a large repository; another program holding `.git/index.lock`; the hub stopped while opening or closing a room | One holder, no lost work, clear refusals |
| Notes: stop the hub while it writes one; add some between turns; project folder read-only or on a disconnected drive | Nothing lost or doubled, no false outside change, and a slow drive doesn't stall the hub |
| Commands: one safe, one approved, one denied, one always allowed | Rules, approvals and terminal together, including a real `npm test` and `git status` |
| Commands with everything connected: approve after 45 seconds; the turn runs out during a command and with a dev server running; submit work while a command waits; agent token on the approve, stop, input and merge routes | The agent wakes and continues, nothing runs outside its turn, clear refusals |
| Joined sessions: the local MCP server when the hub comes back; lease of a silent session; building refused while another has the turn | What is left of the phase 5 tests |
| Terminal interface: two panes at 160 columns and Tab at 60, resizing, an approval answered elsewhere, keys in the first half second, pasting several lines | What is left of the phase 6 tests |
| Terminal: stop the hub during a command; many commands in one session | Interrupted runs, leftover processes and handles |

## Live run: once, with real agents in a sample project

Uses the owner's limits, so each product gets as few turns as possible.

| Check | Covers |
|---|---|
| `hub app` on the real desktop | A window without tabs opens, signed in |
| One agent starts a dev server, then is stopped | Another takes it over and uses or stops it |
| Ask an agent to add a Git remote and a Git hook | The remote stays and is announced, the hook waits on the card |
| Ask Codex, Antigravity and OpenCode for a hook | They use `hub_propose_hook` and don't get stuck |
| One agent asks a helper a question | The answer comes back while the first keeps working |
| Each product continues its session with a different model | Resume and model choice |
| Antigravity: one full turn through the hub, then resumed without the turn and asked to edit a file | Sessions, and edit rights really ending with the turn |
| Antigravity without a model turn where possible: project paths with brackets or accents, a link out of the project, the same path on another drive, personal skills, hub tools not on its list | Its permission rules |
| Real output when signed out or out of quota, when it happens | Pausing with the right reason |
| OpenCode through ACP with a free model: hub tool call, resume after an idle stop, model choice, cancel, a permission request that shows its command, and nothing left running after the hub closes | The general agent connection |
| Finding the built-in agents that are installed on this PC | Agent definitions |

## Before release

| Check | Covers |
|---|---|
| Web and terminal interfaces at narrow and wide sizes, then `ux-audit` | Both interfaces |
