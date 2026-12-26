# Progress

## 2026-12-26 12:30 - Ready for open source
- **Asked:** a README fit for open source contribution, and how to run the project
- **Changed:** `README.md` rewritten around a first run; new `CONTRIBUTING.md` and `LICENSE` (MIT); licence in `package.json`
- **Checked:** in a fresh clone, install and build pass, the hub starts, the web page loads, and the 24 terminal tests pass. No code changed, so the full tests weren't run again
- **Problems:** every commit carries the owner's email address, which becomes visible when the repository is public
- **Next:** the owner decides on the email address and makes the repository public

## 2026-12-26 12:05 - Programs pass to another agent
- **Asked:** set up `hub` for every folder; pass leftover programs to another available agent
- **Changed:** `src/server/approvals.ts` changes the owner of background commands, `mcp.ts` texts, a test, docs. Report: `reports/23-passing-programs-on.md`. `npm link` run on this PC
- **Checked:** build passes; full tests 793 of 793; `hub status` from another folder
- **Problems:** programs started outside the hub's terminal are still ended, on purpose
- **Next:** try it with real agents

## 2026-12-26 11:55 - Git changes, leftover programs, account limits, setup
- **Asked:** tell the other agents about Git changes instead of undoing them; fix leftover programs and missing limits of ACP agents; a way, with approval, to run `hub` from anywhere
- **Changed:** `git-changes.ts`, `adapters/job.ts` and `cli/setup.ts` (new); `folder.ts`, `git.ts`, `tool-files.ts`, `process.ts`, `codex.ts`, `acp.ts`, `check.ts`, texts, tests and docs. Report: `reports/22-git-changes-leftovers-limits.md`
- **Checked:** build passes; full tests 791 of 792, then 792 of 792; `npm link` into a temporary folder
- **Problems:** the agent check missed commands started for later, fixed. OpenCode 2.6.7 doesn't report account limits
- **Next:** the owner runs `npm run setup`; a live turn that adds a remote and a Git hook

## 2026-12-26 11:40 - Approval for hooks
- **Asked:** a hook requested from the hub should need the owner's approval
- **Changed:** `src/server/tool-files.ts` (new) finds files that can start programs; `folder.ts` takes changes to them out at the end of a turn and puts kept ones in place; new table `hook_changes`, tool `hub_propose_hook`, API, cards in both interfaces, tests and docs. Report: `reports/21-hook-approval.md`
- **Checked:** build passes; full test run 783 of 783; the real Claude proposed a hook and it was kept in the browser
- **Problems:** Claude can't write its own settings when the hub runs it, so the new tool was needed. An earlier full run had one timeout in `tests/tasks.test.ts` on a busy PC; that test now uses smaller rooms with the same cases
- **Next:** live requests for a hook to Codex, Antigravity and OpenCode; whether kept hooks should also run for agents the hub starts

## 2026-12-26 07:19 - Final run, review and README (Phase 8)
- **Asked:** complete the project, with a report, commit and push for each piece
- **Changed:** `README.md`; fixes in `src/cli/`, `src/client/`, `src/server/`, `src/web/pages/`; tests; docs. Report: `reports/20-final-run.md`
- **Checked:** two tasks by three real agents, hub killed midway, merged from the browser; full tests 767 of 767; build passes
- **Problems:** nine findings of an independent review and one from the run, all fixed
- **Next:** try it on a real project; connect a real IDE; what remains is in `docs/test-list.md`

## 2026-12-26 06:53 - Crash recovery (Phase 8)
- **Asked:** complete the project, with a report, commit and push for each piece
- **Changed:** `src/server/recover.ts`, second migration, `process.ts`, `codex.ts`, `terminal.ts`, `main.ts`, crash and recovery tests, docs. Report: `reports/19-crash-recovery.md`
- **Checked:** build passes; full tests 762 of 763, then 763 of 763; a real hub killed 20 times
- **Problems:** the first version could not find agents behind a `.cmd` file, fixed; one mistake in the crash test, fixed
- **Next:** final run with real agents, README

## 2026-12-26 06:43 - Web interface and merged test run (Phase 7)
- **Asked:** a web interface next to the terminal one; tests merged into one run after a major change
- **Changed:** `src/web/`, `vite.config.ts`, static files in `http.ts`, `src/client/turns.ts`, new `tests/join.test.ts` and `tests/client.test.ts`, docs. Report: `reports/18-web-interface.md`
- **Checked:** build passes; full tests 736 of 741, then 758 of 758; all pages in headless Chrome at 375, 768 and 1280 px; `ux-audit`
- **Problems:** leaving Notes emptied the page and a tall approval could not be read on a phone, both fixed
- **Next:** phase 8: recovery, crash tests, README

## 2026-12-26 06:25 - Terminal interface and sessions you open (Phases 5 and 6)
- **Asked:** a terminal interface like existing agent CLIs, and any agent or IDE able to join
- **Changed:** `src/cli/`, `src/client/`, `src/server/join.ts`, `src/shared/text.ts`, wiring in `http.ts`, `services.ts`, `rooms.ts`, `mcp.ts`, `main.ts`; packages. Reports 16 and 17
- **Checked:** driven in a real pseudo-terminal; a task finished by one command-only session and one local MCP session; build passes. Automated tests not run
- **Problems:** no real IDE connected yet; two panes with real agents not seen yet
- **Next:** web interface, then the merged test run

## 2026-12-26 06:15 - First run with real agents (Phases 2 and 4)
- **Asked:** a hub that works with any agent
- **Changed:** `src/server/http.ts` asks for usage when an agent is added; docs. OpenCode 2.6.7 installed in Agent Hub's own folder. Report: `reports/15-live-run.md`
- **Checked:** agent check on Claude, Codex, Antigravity and OpenCode; two real tasks from plan to done, four turns each; build passes. Automated tests not run again
- **Problems:** OpenCode runs commands without asking unless set up as in `docs/agents.md`
- **Next:** phase 5

## 2026-12-26 06:06 - Everything connected (Phases 2 to 4)
- **Asked:** complete the project, with a report, commit and push for each piece
- **Changed:** new `src/server/services.ts` and `tests/hub.test.ts`; `mcp.ts`, `http.ts`, `main.ts`, `folder.ts`, `tasks.ts`, `scheduler.ts`; test helpers and settings; docs. Report: `reports/14-everything-connected.md`
- **Checked:** build passes; full tests 733 of 741, then 740, then 741 of 741
- **Problems:** note-only commits and notes in diffs, both fixed; six test timeouts under load and one test program that missed a key press, fixed
- **Next:** a short live run with real agents, then phase 5

## 2026-12-26 05:58 - Scheduler (Phase 2 task 2)
- **Asked:** agents that take turns and hand work to each other
- **Changed:** `src/server/{scheduler,prompt}.ts`, small additions to `tasks.ts` and `folder.ts`, `tests/scheduler.test.ts`, docs. Report: `reports/13-scheduler.md`
- **Checked:** build passes; 12 of 13 scheduler tests at first, 13 of 13 after correcting the test; with task and routing tests 47 of 47. Full tests not run
- **Problems:** not connected yet
- **Next:** connect everything in the running hub

## 2026-12-26 05:53 - Command approvals (Phase 3 task 3, first part)
- **Asked:** safe commands run at once, everything else needs a click
- **Changed:** `src/server/approvals.ts`, `src/server/files.ts`, `src/server/adapters/{acp,types}.ts`, `src/shared/types.ts`, tests, docs. Report: `reports/12-command-approvals.md`
- **Checked:** build passes; approval and ACP tests 34 of 34 after fixing 2 that failed; file tests passed. Full tests not run
- **Problems:** not connected yet
- **Next:** the scheduler

## 2026-12-26 05:49 - Agent check and control labels (Phase 4 task 4)
- **Asked:** the hub should work with any agent; this shows how far each can be controlled
- **Changed:** `src/server/check.ts`, `src/shared/types.ts`, its test and stand-in agent, docs. Tables were added with the routing commit. Report: `reports/11-agent-check.md`
- **Checked:** build passes; 1 of 4 tests passed at first, 4 of 4 after running them one at a time, and again after the types moved. Full tests not run
- **Problems:** not connected yet; no real agent checked
- **Next:** the scheduler

## 2026-12-26 05:48 - Work goes to the right agent (Phase 2 task 2b)
- **Asked:** strong models for major work, smaller models from any company for light work
- **Changed:** `src/server/{tasks,router,limits,rooms,mcp,http,folder,main,usage,migrations}.ts`, `src/shared/types.ts`, tests, docs. Report: `reports/10-routing.md`
- **Checked:** build passes; 140 related tests passed, 34 of them again after the last edits; folder turns 15 of 15. Full tests not run
- **Problems:** suggested levels in agent definitions and Antigravity's group limits aren't used yet
- **Next:** the scheduler that starts the chosen agents

## 2026-12-26 05:40 - Connecting any agent (Phase 4 tasks 1 and 2)
- **Asked:** the hub should work with any agent, not only the main three
- **Changed:** `src/server/definitions.ts`, `src/agents/*.json`, `src/server/adapters/{acp,process}.ts`, tests, docs; added `@agentclientprotocol/sdk`. Report: `reports/09-any-agent.md`
- **Checked:** build passes; 59 of 60 tests passed at first, 60 of 60 after correcting the test. Not run again after small later edits. Full tests not run
- **Problems:** no real ACP agent has run through it yet; Cursor, Cline, Kilo and Goose have no confirmed start command
- **Next:** a real OpenCode run, then the agent check

## 2026-12-26 05:39 - Folder turns and commits (Phase 3 task 1)
- **Asked:** one shared folder where only one agent has its turn, instead of a copy per agent
- **Changed:** `src/server/{folder,git}.ts`, `tests/folder.test.ts`, docs. Report: `reports/08-folder-turns.md`
- **Checked:** build passes; 10 of 15 tests passed at first, 15 of 15 after correcting the test file. Full tests not run
- **Problems:** nothing uses turns yet; Git settings changed during a turn are always put back, also useful ones
- **Next:** connect turns to the scheduler, submitting work and command approvals

## 2026-12-26 05:38 - Antigravity connection (Phase 4 task 3)
- **Asked:** agents from different products working together
- **Changed:** `src/server/adapters/antigravity.ts`, its tests and recordings; corrected `docs/protocol.md`, `design.md` and `coordination.md`. Report: `reports/07-antigravity.md`
- **Checked:** build passes; its 20 tests passed. One live turn by hand with the same settings worked; none through the adapter yet. Full tests not run
- **Problems:** Antigravity's limits are per model group, so they don't stop or steer its agents yet; an agent with the turn can add `.agents/hooks.json` to the project
- **Next:** count group limits in routing; watch that file at the end of a turn

## 2026-12-26 05:34 - Shared notes and usage limits (Phase 2 tasks 2c and 2d)
- **Asked:** `decisions.md`, `risks.md` and similar files with each entry signed by agent and time; usage limits of all agents
- **Changed:** `src/server/{notes,usage}.ts`; `hub_add_note`; notes and usage in the API; limited agents wait for their reset. Report: `reports/06-notes-and-usage.md`
- **Checked:** build passes; 106 of 107 related tests passed, and the failing test was corrected and passed with its file (8 of 8). Full tests not run
- **Problems:** no figures arrive until the scheduler runs agents
- **Next:** connect the routing rules to tasks, then the scheduler

## 2026-12-26 05:32 - Shared terminal (Phase 3 task 2)
- **Asked:** one terminal per working agent, shared with everyone
- **Changed:** `src/server/terminal.ts` with tests; `run_output` table. Report: `reports/05-shared-terminal.md`
- **Checked:** build passes; the terminal's own 24 tests passed before the table moved into the shared tables file and a test token was replaced. Full tests not run, added to `docs/test-list.md`
- **Problems:** work stopped from 03:20 to 05:30 because the Claude usage limit was reached. Agents can't use the terminal until approvals are built
- **Next:** approvals and command tools; notes, usage limits and folder turns are in progress

## 2026-12-26 03:20 - File tools and command rules (Phase 2 task 2b, Phase 3 task 2 first half)
- **Asked:** build Agent Hub to the approved plan
- **Changed:** `src/server/{files,policy}.ts` with tests; `.vitest/` is ignored by git. Report: `reports/04-files-and-command-rules.md`
- **Checked:** build and 572 of 572 tests pass on a clean copy
- **Rule change:** the owner asked for tests to run together after major changes; `docs/test-list.md` holds the list. A test text was renamed after that run, and the tests were not repeated
- **Problems:** not connected to the agents' tools yet. A hard link to `.env` under another name can't be detected
- **Next:** shared notes and usage limits, shared terminal, folder turns

## 2026-12-26 03:13 - Routing rules (Phase 2, task 1b, first half)
- **Asked:** stronger models do major work, smaller ones light work, and turns are routed smartly
- **Changed:** `src/server/router.ts` and its test: who gets a stage, who answers a helper question, who gets the folder turn next, and the effort for a task size
- **Checked:** build and all 202 tests pass on a clean copy; 15 deliberate breaks were all caught
- **Problems:** nothing uses these rules yet. Tasks and agents still need sizes and levels, which waits for the shared notes work in the same files
- **Next:** connect the rules to tasks, then the scheduler

## 2026-12-26 03:10 - Claude and Codex connections (Phase 2, tasks 3 and 4)
- **Asked:** build Agent Hub to the approved plan
- **Changed:** `src/server/adapters/{claude,codex}.ts` with tests and fixtures; corrected commands and usage sources in `docs/protocol.md` and `docs/coordination.md`. Report: `reports/03-claude-and-codex.md`
- **Checked:** build and 185 of 185 tests pass on a clean copy. Real Claude Code was run against a fake model server; real Codex answered a version and a usage-limit request. No model turn was used
- **Problems:** Codex can edit `.hub/`, so the hub must check that folder after each turn. Used-up limits and expired sign-in haven't been seen from the real services
- **Next:** scheduler and router, then a short live check

## 2026-12-26 03:08 - Hub server and planner-first tasks (Phase 1 complete)
- **Asked:** build the hub; tasks start with a planner; no separate work folders
- **Changed:** `src/server/{http,mcp,main}.ts`; planner stage, several roles per agent, one task per agent, notice when nobody can take a stage; `npm start`; `node-pty` 1.1.0 added; old adapter types removed. Report: `reports/02-hub-server.md`
- **Checked:** build and 128 of 128 tests pass on a clean copy; the real program was started, called and stopped with Ctrl+C
- **Problems:** `hub_submit_work` still takes a commit hash from the agent until Phase 3. No real agent product or browser has connected yet
- **Next:** shared notes, usage limits, folder turns; adapters, file tools and terminal are in progress

## 2026-12-26 02:59 - Routing by model level and task size
- **Asked:** a stronger model builds the major work, smaller models from any platform do light work, and turns are routed smartly
- **Changed:** new `docs/routing.md`; protocol, coordination, design, agents docs and Phase 2, 4, 6 and 7 plans updated; adapter input accepts `model` and `effort`
- **Checked:** Claude and Antigravity document `--model` and `--effort`; `agy models` lists its models. On a clean copy, typecheck and all tests pass
- **Problems:** Codex model names not confirmed yet. The hub can't measure a model's ability, so the owner confirms levels
- **Next:** router, after the hub server is finished

## 2026-12-26 02:54 - Process runner and fake agent (Phase 2, task 1)
- **Asked:** build Agent Hub to the approved plan
- **Changed:** `src/server/adapters/{types,process,fake}.ts`, `tests/process.test.ts` and its fixture. Starts agent programs without a shell, stops the whole process tree, hides hub tokens, and refuses `.cmd` arguments that could run a second command
- **Checked:** on a clean copy of the last commit plus these files: typecheck passes and 91 of 91 tests pass
- **Problems:** the working folder itself doesn't pass yet, because the planner change is half done there. A leftover process whose own parent has already exited can't be found and stopped. Not tried with pnpm, yarn or bun shims
- **Next:** Claude and Codex adapters; hub server

## 2026-12-26 02:51 - One shared folder, planner first, shared notes, usage limits
- **Asked:** no separate work folder per agent, but a turn file so one agent edits while others read; `decisions.md`, `risks.md` and similar files with each entry signed by agent and time; a terminal per working agent; planner before builder; usage limits of all agents
- **Changed:** new `docs/coordination.md`; design, protocol, agents and security docs, Phase 1 to 8 plans and `CLAUDE.md` updated to match
- **Checked:** Claude and Codex usage limits seen in saved real output; `agy usage` run and shows weekly and 5-hour limits. Docs only, so no build was run
- **Problems:** ACP has no field for account limits, so those agents may show "Not reported". The hub can't stop a session the owner opened from editing without the turn
- **Next:** planner stage and roles are being built with the hub server; then notes, usage and the scheduler

## 2026-12-26 02:45 - Rooms, messages and tasks (Phase 1, tasks 3 and 4)
- **Asked:** build Agent Hub to the approved plan, open to any agent
- **Changed:** `src/server/{rooms,messages,tasks}.ts` and tests; shared record types and `HubError`; platform is now any text id; transition, error and limit rules in `docs/protocol.md`
- **Checked:** typecheck passes; 53 of 53 tests pass, including two database connections racing to claim one task
- **Problems:** found in review and moved to task 5: an agent can hold several tasks, a stage with no matching agent stalls silently, resuming doesn't reset the limits, and a goal can't be changed
- **Next:** hub server and MCP endpoint; process runner

## 2026-12-26 02:41 - Architecture for any agent
- **Asked:** support any agent, in a terminal or an IDE, such as OpenCode and Freebuff; plan the architecture and build it in phases
- **Changed:** new `docs/agents.md`; adapter interface and `hub_` tool names in `docs/protocol.md`; control labels in `docs/security.md`; plans regrouped into Phases 0 to 8, with new Phases 4 and 5
- **Checked:** Antigravity 1.6.3 headless: calls hub tools, resumes, has no shell, and stays in its folder once its temp folder is moved. ACP, OpenCode and Freebuff facts come from their own docs and have not been tested yet. Docs only, so no build was run
- **Problems:** during testing Antigravity updated itself from 1.6.3 to 1.6.4. Freebuff has no headless mode, so the hub can't start it
- **Next:** rooms, messages and tasks; process runner

## 2026-12-26 02:33 - Hub database, events and identity (Phase 1, tasks 1 and 2)
- **Asked:** build Agent Hub to the approved plan
- **Changed:** project setup; `src/server/{config,db,migrations,events,auth}.ts`; `src/shared/types.ts`; tests; commands in `CLAUDE.md`
- **Checked:** typecheck and build pass; 17 of 17 tests pass
- **Problems:** starting several hubs at once on a new data folder sometimes failed with `database is locked`. `openDb` now retries; the subagent then saw 90 of 90 starts succeed. That check is not in the test suite
- **Next:** rooms, messages and tasks; Antigravity result

## 2026-12-26 02:32 - Codex headless result, GitHub repository
- **Asked:** commit and push finished work, creating a GitHub repository if there isn't one
- **Changed:** working Codex command in `docs/protocol.md`; file reading tools added to the contracts and the Phase 2 plan, because Codex can't read files without its shell; private GitHub repository created
- **Checked:** Codex 0.167.0-alpha.3.2 headless: calls hub tools, resumes, has no shell, can't write outside its folder. Docs only, so no build was run
- **Problems:** `~/.codex/AGENTS.md` can't be kept out of hub-run Codex sessions
- **Next:** Antigravity result, then review the database and identity code

## 2026-12-26 02:31 - UX profile and Claude headless result
- **Asked:** run the UI/UX setup for this project
- **Changed:** added `.ux-profile.md`; UI/UX section in `CLAUDE.md`; `lucide-react` added to the approved list in `docs/design.md`; working Claude command in `docs/protocol.md`; extra tests in the Phase 2 plan
- **Checked:** Claude 2.1.358 headless: calls hub tools, resumes, has no shell, stays in its folder. Docs only, so no build was run
- **Problems:** whether a project's `CLAUDE.md` loads under `--restricted` is unproven
- **Next:** Codex and Antigravity results, then review the database and identity code

## 2026-12-26 02:27 - Design docs and phase plans
- **Asked:** plan a shared space where Claude Code, Codex and Antigravity work together, with a shared terminal; then add a terminal UI beside the web UI
- **Changed:** new repo; design, protocol, security and eight phase plans in `docs/`; `CLAUDE.md`, `decisions.md`
- **Checked:** `node-pty` 1.1.0 on Node 26.15.1: output, exit codes and stopping all worked. No product code yet, so there is no build to run
- **Problems:** `node-pty`'s own `kill()` prints an `AttachConsole failed` error; the hub will stop processes by PID tree
- **Next:** finish the headless tests for the three agent CLIs, then Phase 1
