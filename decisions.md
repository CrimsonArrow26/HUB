# Decisions

## 2026-12-26 - Antigravity always sees its write tools
- **Choice:** the same agent definition in every turn. Permission rules refuse writing without the folder.
- **Why:** Antigravity keeps the tools a conversation started with. One that began with a question could never edit files, and used shell commands that needed approval.
- **Alternative:** a new conversation each time the folder is given, which would lose what it knew.
- **Trade-off:** one barrier instead of two in read-only turns. Existing agents start one new conversation.

## 2026-12-26 - The feed shows an account of each turn, not every command
- **Choice:** one row per working agent, then the agent's own walkthrough with a count of steps and commands. `/logs` has the rest.
- **Why:** the owner found the running commands hard to follow and asked for a walkthrough, with the logs on request.
- **Trade-off:** the walkthrough is the agent's own words. The counts, including failed commands, come from the hub.

## 2026-12-26 - The hub picks a model for each task
- **Choice:** the model setting `auto`, on by default for Claude, Codex and Antigravity. Definitions mark one model per level for it. The agent's level becomes the strongest model it may use.
- **Why:** routing only chose between agents. With one agent per product, all of them "standard" and on the product's default model, light work ran on the strongest model.
- **Alternatives:** asking the owner to add one agent per model (more sessions and set-up); a model that chooses the model (costs usage and can't say why).
- **Trade-off:** changing model during a conversation makes the product read it again once. After a failed turn, the product's default is used.

## 2026-12-26 - A removed agent keeps its row
- **Choice:** `/remove` marks the agent and frees its name. Its messages, tasks and turns stay.
- **Alternative:** deleting the row, which would leave history without a name or delete it too.

## 2026-12-26 - The hub restarts itself after an update
The owner's window met a hub from before an update and got an error. An id made from the server's own files shows the difference; a version number would have to be raised by hand at every change. A hub with working agents or running commands is left alone, with a notice, as `hub stop` does.

## 2026-12-26 - A message from the owner always gets an answer
Before, plain text woke nobody, nothing ran until `/goal` or `/start`, and an agent with its own permissions couldn't answer without a task. The owner typed a request four times and heard nothing. Now one agent answers plain text, and typing starts the room. Waking every agent for each message was the alternative; it uses every account's limit and brings several answers, so that is what `@all` is for. The folder turn can now be without a task. A hidden task for every question was the alternative, but it would fill the task list. SQLite removes the two `NOT NULL` rules in place, so no table is rebuilt.

## 2026-12-26 - Ask before opening a folder for the first time
The owner chose a question over refusing some folders. `hub` and `hub dashboard` ask once per folder and keep each yes in `trusted-folders.json` in the hub's data folder, not in the project, where an agent or a cloned repository could write it. Rooms made before this are asked about too. A room made in the web interface isn't asked about there, because its folder is typed in by hand.

## 2026-12-26 - Agents' text is shown formatted, with a colour per agent
The owner wants tables, lists and colours in the session, as other coding agents show them. `marked` only reads the Markdown and the hub draws the result itself, so no HTML from an agent reaches the page. A parser of our own would get tables and nested lists wrong. `string-width` measures wide characters; ink uses it already. This adds five agent colours to the one accent of the UX profile, for names only, with a contrast of at least 4.5 to 1.

## 2026-12-26 - The app window is the web interface in Edge
The owner asked for a graphical interface next to the terminal. Edge comes with Windows and can show a page in a window of its own, so this needs no package and no second interface. Electron or Tauri would add a large dependency or a build step for the same page. The dashboard in the terminal is drawn with ink, which the feed already uses.

## 2026-12-26 - Notes can stay on this PC, by Git's own exclude file
Owner's choice: notes are committed by default, with a setting per project to keep them local. It is a line in `.git/info/exclude`, not a field in the database: Git itself then leaves the notes out, for the hub and for the owner's own commits alike. The alternative, `.gitignore`, would add a change to the project that others see. If Git already has notes, the hub refuses, because a setting can't take them out of history.

## 2026-12-26 - The work log leaves the repository
Owner's choice before going open source: `progress.md`, `reports/` and `docs/plans/` stay on the owner's PC. They help the owner, not contributors. `decisions.md` stays, because it explains the code. Earlier commits still hold the files.

## 2026-12-26 - MIT licence
The owner wants the project to be open source. MIT is short, widely known and fits the packages used. Alternatives: Apache-2.0 (adds a patent grant, longer) and GPL-3.0 (changed versions that are shared must stay open). Chosen as the default; the owner can change it before the repository becomes public.

## 2026-12-26 - Background commands change owner, hidden programs end
Owner's choice: programs an agent leaves running pass to another agent. This covers commands started in the shared terminal, which the owner has seen and whose output everyone can read. Programs an agent starts outside it are still ended with the agent: passing those on would keep something running that nobody approved.

## 2026-12-26 - Git changes are announced; the ones that can start programs wait for a click
Owner's choice: Git changes should be shared like other files instead of being undone. Settings that only name remotes, branches or people stay, and everyone in the room is told. The list of these is short and fixed: Git has many settings that start a program, and new versions add more, so everything not on the list goes to the owner's card. Keeping everything was the alternative; one line in `.git/config` could then run a program the next time the owner uses Git.

## 2026-12-26 - Windows ties agents to what they start
Each agent runs in a Windows job object, so its leftovers can be found and ended when it exits, and Windows ends them if the hub dies. It is called through `node:ffi`, which needs no package but is experimental in Node 26. Without it the hub works as before, with the record of started programs. Leftovers get 2 seconds to finish.

## 2026-12-26 - Account limits over ACP
Corrects "ACP has no field for account limits" below. The protocol has an experimental one, `quota/status`. The hub reads it with the package's stable part and checks every value itself, because the shape may change.

## 2026-12-26 - "hub" is set up by npm link, after a question
`npm run setup` says what it will do and asks. npm's own folder is normally on PATH already, so the hub never edits PATH; if the folder is missing there, it says which one to add. Editing PATH from a script can damage it.

## 2026-12-26 - A hook an agent writes waits for one click
The owner wants to be able to ask an agent for a hook. The hub can't tell whether a hook is the one that was asked for, so it shows the exact change instead of allowing it by itself. Blocking hooks completely was the alternative; it would also stop the useful ones. These changes have their own table, because command approvals end with the turn and with the hub, and these must outlive both.

## 2026-12-26 - An approval that waits during a crash is closed
The plan was to keep it open. The agent that asked is gone by then, so approving it would run a command nobody waits for. The agent is told and asks again if it still needs it.

## 2026-12-26 - One hub per data folder, held by a database lock
A second hub on another port would take the first one's agents for leftovers and stop them. Windows frees the lock however the hub ends, so unlike a file with a process number it can't go stale.

## 2026-12-26 - The hub serves the web files itself
It reads the built files once at start and answers only for those. `@fastify/static` was added and removed again: it maps addresses to files on disk, which needs care about paths outside the folder, for no gain with six files.

## 2026-12-26 - The terminal interface is written without JSX
Node runs TypeScript but not JSX. Calling `createElement` directly keeps `hub` free of a build step. The alternative, compiling with Vite first, means `hub` breaks whenever the build is missing or old.

## 2026-12-26 - Sign-in links for the web interface work once
`hub web` opens an address with a code that works once, for two minutes. The page exchanges it for the key and keeps that in its own storage. A cookie was rejected because browsers send it to every port on this PC, including servers that agents start.

## 2026-12-26 - OpenCode is restricted by its own policy setting
It runs commands without asking as it comes. A `policies` entry denies its shell and, unlike `permissions`, a project's own settings can't undo it. It then uses `hub_run_command` like the others. The alternative, letting it ask for each command, depends on the agent describing its command honestly.

## 2026-12-26 - Notes alone make no commit in an agent's name
A tester's turn would otherwise add a commit that holds only the hub's notes, which looks like code from the tester and becomes the commit to review. Notes go into the next commit with real work, or into the hub's own when you merge or close the room. Diffs leave them out.

## 2026-12-26 - The hub claims a task for the agent it starts
Whether an agent can edit files is fixed when its turn starts, so the hub must know the task first. Letting the agent claim it would need a second turn for building. Sessions you opened still claim tasks themselves.

## 2026-12-26 - Agents may edit normal project files with their own tools during their turn
Asking you for every edit would make agents such as OpenCode unusable, and the main three already work this way. The path must be inside the project after following links, and not protected. Their commands follow the same rules as the hub's own terminal.

## 2026-12-26 - Unclear check results count as Own permissions
A missing file alone doesn't prove an agent has no shell, so Hub-controlled needs the command to arrive through the hub. The check always refuses the command and proves a run with a value only a program can work out. Your confirmation covers one agent definition, version and location, not each room, so it isn't asked repeatedly.

## 2026-12-26 - One agent per stage, and only it can claim
The hub tells one agent instead of everyone who could do the work. That avoids races and waking several agents for one job, which would use their limits. The cost is a wait of up to 5 minutes if that agent doesn't respond.

## 2026-12-26 - A new plan cancels the parts nobody started
Keeping them would leave duplicates, and deleting them would lose history, so there is a `cancelled` status. Started parts stay, because their work may already be committed.

## 2026-12-26 - Use the protocol's own package for ACP
`@agentclientprotocol/sdk` 2.16.1, Apache-2.0, from the protocol's maintainers. It supplies the message types and connection handling. The hub reads the agent's output itself, because the package logs lines it can't read. Alternative: write the protocol by hand, which would have to follow every change to it.

## 2026-12-26 - Tests run together after major changes
Owner's choice, to save time. Checks collect in `docs/test-list.md` and similar ones are merged. The build still runs before each commit. The cost is that a fault can reach GitHub before the next full run, so the log says when tests were not run.

## 2026-12-26 - Packages can be added without asking
Owner's choice, so work can continue unattended. The recommended option is used, after checking its name, publisher, licence and install scripts. Each one is still recorded here.

## 2026-12-26 - Route work by model level and task size, with fixed rules
Owner's choice: strong models for major work, small ones for light work, to save usage limits. The hub decides with fixed rules instead of asking a model, so routing costs nothing and each choice can be explained. Levels are suggested and the owner can change them, because the hub can't measure a model's ability. Major work waits for a strong agent's limit to reset rather than going to a light one, unless the owner assigns it.

## 2026-12-26 - One shared folder with turns, not a worktree per agent
Owner's choice. All agents work in the project folder and only the turn holder can change files. This avoids duplicate folders and merging between agents; the cost is that only one agent builds at a time, while others plan and review. The database decides who has the turn and `.hub/turn.json` shows it, because a file alone can't stop two programs taking it at once. Replaces the worktree design.

## 2026-12-26 - Every task starts with a planner
Owner's choice: a proper plan is worth the extra step. Agents can have several roles, so two agents are still enough. Replaces "Every task starts with a builder".

## 2026-12-26 - The hub writes the shared notes
`decisions.md`, `risks.md` and the other files live in the project's `.hub/` folder. The hub adds each entry with the agent's name and time, so entries can't be forged or overwritten. They are kept apart from the project's own files of the same name.

## 2026-12-26 - Show only usage limits an agent reports
Claude, Codex and Antigravity report theirs. ACP has no field for account limits. The hub shows "Not reported" and never estimates.

## 2026-12-26 - Every task starts with a builder
Tasks go builder, reviewer, tester. A separate starting role per task would need its own transitions for little gain, so `hub_create_task` won't offer it.

## 2026-12-26 - One task per agent at a time
Each agent has one worktree, so two tasks at once would mix their changes. `hub_claim_task` refuses a second one.

## 2026-12-26 - Any agent, through four ways to connect
The owner asked for support beyond three products, in terminals and IDEs. The core stays product-neutral. Agents connect through a native adapter, the Agent Client Protocol (ACP), MCP or plain commands. ACP was chosen as the general way to start agents because one adapter reaches 46 registry agents. Alternatives: one adapter per product (never finished), or driving terminal screens automatically (fragile, and for Freebuff it would bypass the ads that fund it). Details in `docs/agents.md`.

## 2026-12-26 - Control labels instead of a blanket safety promise
ACP agents may run commands without asking. Each agent is labelled Hub-controlled, Asks first or Own permissions, based on a check judged from the disk and hub records. Alternative: refuse agents that can't be controlled, which would exclude most of them.

## 2026-12-26 - Hub tools are prefixed with hub_
Codex and Antigravity have their own `send_message` tool.

## 2026-12-26 - The interface token lives in a file
The terminal and web interfaces must read it after a restart, so it is in `<data folder>/ui-token`, not the database. Agent tokens are stored only as hashes. A damaged file stops the hub with a message instead of being replaced silently.

## 2026-12-26 - The hub provides file reading tools
Codex reads files through its shell, so removing the shell leaves it blind. The hub adds `list_files`, `read_file` and `search_files`, limited to the agent's worktree. Alternative: keep Codex's sandboxed shell. Rejected because it runs commands without approval, can read files outside the worktree and can reach the hub directly.

## 2026-12-26 - UI direction
Chosen by the owner: Linear style, WCAG 2.1 AA, utilitarian voice, Lucide icons. Alternatives offered: Raycast, Stripe or Apple Native style; AAA; warm or direct voice; Tabler or hand-drawn icons. Details in `.ux-profile.md`.

## 2026-12-26 - Hub-run Claude uses --restricted and an explicit tool list
Without them, user and project hooks run commands even when Claude has no shell. `--restricted` alone still leaves subagent and other tools available. Command and evidence notes in `docs/protocol.md`.

## 2026-12-26 - Terminal UI as well as web UI
Requested by the owner after the plan was approved. Both use one client library and one API. The terminal UI comes first (Phase 4) because it makes the hub usable sooner; the web UI becomes Phase 5, and later phases move by one. Library: `ink`, approved by the owner. Alternative: hand-written ANSI drawing, which avoids a dependency but means owning input editing, wrapping and resizing.

## 2026-12-26 - Stop terminal processes by PID tree
`node-pty` 1.1.0 installs from its prebuilt binary on Node 26.15.1 and returns correct output and exit codes. Its `kill()` works, but a helper process prints `AttachConsole failed`. The hub will use `taskkill /T` on the PID it started. Alternative: `@lydell/node-pty`, not needed.

## 2026-12-26 - One terminal per command
Each command runs in its own ConPTY tab instead of one persistent shell. This gives reliable exit codes and no interleaved typing. Cost: `cd` and variables don't carry over.

## 2026-12-26 - Hub-run and joined agents
Both share one room. Hub-run agents can be woken; joined sessions can't. Chosen by the project owner over supporting only one kind.

## 2026-12-26 - Ask only for risky commands
A short exact list runs freely and everything else needs approval. Alternatives: approve everything, or never ask.

## 2026-12-26 - Built-in SQLite
`node:sqlite` avoids a native dependency. Alternative: `better-sqlite3`.
