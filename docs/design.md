# Agent Hub design

Approved 2026-12-26. Tool, table and adapter contracts are in [protocol.md](protocol.md); connecting any agent is covered in [agents.md](agents.md); threats are in [security.md](security.md).

## Context

You use Claude Code, Codex and Antigravity, but they can't talk to each other, hand off work or see one another's terminal. Agent Hub is a local app that puts them in one room. You give a goal; one agent plans, another builds, others review and test; you watch and step in from a web page.

Similar open-source tools exist (open-agent-bridge, Agent Room, agent-mcp-hub). Most focus on messaging. This one aims at **reliable coordination**: work is not lost in a crash, two agents never own one task, and risky commands wait for you.

**Your decisions**
- Hub-run agents **and** sessions you open yourself can join the same room.
- First version: agents build code together, with a task board and one shared project folder. One agent at a time changes files (changed 2026-12-26; it was a worktree per agent).
- Safe commands run straight away; everything else needs your click.
- Build with subagents. Open a terminal window only when subagents run in parallel.

- Any agent can take part, in a terminal or an IDE (added 2026-12-26). See [agents.md](agents.md), which replaces anything here that names only three platforms.

**Not in v1:** cloud hosting, multiple users, macOS/Linux, automatic merging.

## What I found on this PC

| Finding | Effect on the design |
|---|---|
| Claude Code 2.1.358, `agy` 1.6.3 on PATH | Used directly |
| Codex 0.167.0-alpha is bundled in the desktop app, not on PATH, in a hash-named folder | Hub finds the newest `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe`; a setting can override it |
| All three have headless mode, JSON output and resume | One adapter interface fits all |
| `codex exec resume` has no `--sandbox` or `--cd` flag | Set the sandbox with `-c`, and the folder through the process's working directory |
| Reports of Codex cancelling MCP calls in headless mode, and of older `agy -p` losing output | Must be tested before building on them (Phase 0) |
| Node 26 includes SQLite 3.54 and runs TypeScript directly | No database package or server build step |
| No Visual Studio C++ tools were listed | `node-pty` must install from a prebuilt binary (Phase 0) |

## Architecture

```
 Web UI (React, xterm.js) ──WebSocket──┐
 Terminal UI (hub) ──────WebSocket──┤
                                       │
 Hub-run agents ── MCP over HTTP ──► HUB 127.0.0.1:4777 ──► SQLite
 Sessions you open ─ MCP over HTTP ─►  │
                                       ├─► Adapters: start/resume claude, codex, agy
                                       ├─► Terminal: one ConPTY per command
                                       └─► Project folder: one turn at a time, notes in .hub/
```

One Node process. State changes and their event are written in the same transaction; the UI replays events by sequence number after a reconnect. Hub data lives in `%LOCALAPPDATA%\agent-hub`. Shared notes live in the project's `.hub/` folder.

**Dependencies (approving this plan approves these):** `fastify`, `@fastify/websocket`, `@modelcontextprotocol/sdk`, `zod`, `node-pty`, `react`, `react-dom`, `@xterm/xterm`, `@xterm/addon-fit`, `ink`, `lucide-react`, `@agentclientprotocol/sdk`. Dev: `typescript`, `vite`, `@vitejs/plugin-react`, `vitest`, `@types/node`, `@types/react`, `@types/react-dom`. If `node-pty` fails on Node 26, use `@lydell/node-pty`.

### Rules that matter

**Waking agents**
- A message from you always gets an answer: plain text wakes one agent, chosen by `docs/routing.md` as for planning, `@name` wakes that agent and `@all` every agent. It also starts the room if needed. The other agents read plain text with their next work.
- Between agents, only a direct message or an assigned task wakes one. Their messages to everyone don't, which prevents most reply loops.
- Answering needs no task and only lets the agent read. If you ask for changes, it adds tasks. An agent with its own permissions has the project folder while it answers, so two never run at once.
- One turn at a time per agent. Messages arriving mid-turn are batched into the next.
- Messages are acknowledged only after a successful turn. A failed turn is retried up to 3 times, then the agent is marked failed and you are told.
- The hub can't wake a session you opened. The UI shows "Waiting for you to prompt it".

**Tasks**
- `open → planning → ready → in_progress → review → testing → done`, plus `blocked`. Every task is planned before it is built.
- Claiming gives a 10-minute lease with a rising number. Hub calls and a live hub-run turn renew it. Updates using an old number are rejected.

**Routing** (full rules in [routing.md](routing.md)): strong models plan and build major work, smaller ones do light work, tests and quick lookups. The hub picks the agent from its level, usage limits and company, and shows the reason. Fixed rules decide, so routing uses no model turns.

**Limits:** 40 turns per goal, 6 agent-to-agent messages in a row without task progress, 20 minutes per turn. Reaching one pauses the room until you resume it. Stored per room, but neither interface can change them yet.

**One folder, one turn** (full rules in [coordination.md](coordination.md))
- All agents share the project folder, on the branch `hub/<room>`. Only the agent holding the turn can change files; the others read.
- The hub commits at the end of each turn with that agent as author. Hub commits disable hooks, since an agent could edit a repo-stored hook to run code. They never include `.env*` or hub config files.
- Only you can merge. If there is a conflict, the hub stops and changes nothing.
- Decisions, risks, questions and findings go in `.hub/*.md`, each entry with the agent's name and the time.

**Usage limits** are shown for every agent whose product reports them. The rest say "Not reported".

**Dashboard:** `/dashboard` or `hub dashboard` draws the room as panels in the terminal, from the same state as the feed. A working agent shows its time and current step. The terminal reports when its window is chosen (`CSI ?1004h`); then, when the dashboard opens and when agents finish, the hub asks for the usage limits again, at most every 30 seconds. `/app` or `hub app` opens the web interface in an Edge window without tabs; without Edge it opens in the browser.

**Formatted text:** `src/client/rich.ts` turns Markdown into blocks that both interfaces draw (`src/cli/ui/Rich.ts`, `src/web/Rich.tsx`). HTML stays text, pictures aren't loaded, links show their address and can't be clicked, and a table with too many cells is shown as written, so an agent can't hide anything. The hub's own messages, commands waiting for approval and command output are never formatted.

**Typing commands:** in the terminal interface, `/` lists the commands and `@` the agents. The list narrows with each letter, then offers the agents, tasks or choices the command needs. It comes from the commands' own usage texts (`src/cli/suggest.ts`), so a new command appears by itself. Ctrl+Backspace deletes a word, as do Alt+Backspace and Ctrl+W.

**Shared terminal**
- Each command gets its own terminal tab that all agents and you can read, so agents can't type over each other and exit codes are reliable. Trade-off: `cd` and variables don't carry over between commands.
- Long-running commands such as dev servers continue in the background and can be read or stopped. They pass to the agent that has the folder next, or to another that can work if theirs can't go on, and end when there is none.
- Only you can type into a running command in v1.

**Command safety**
- Runs without asking: `git status`; `git diff` and `git log` with a short list of read-only flags; `npm test`; `npm run test|build|lint|typecheck`.
- Everything else asks, including `npm install`, `npx`, and anything containing `; & | < > $ % ^ ! ( )`, backticks, quotes or newlines.
- "Always allow" covers one exact command in one project.
- Each agent's built-in shell must be turned off or sandboxed so it can't skip approval. Phase 0 proves this per platform.

**Limits of this safety, to be stated in the README**
- It is not a sandbox. `npm test` runs code the agents wrote.
- Sessions you open yourself keep their own shell and permissions; the hub controls only what goes through it.

**Access**
- Listens on `127.0.0.1` only and checks `Host` and `Origin`.
- Each agent has its own token, which sets its identity; agents can't choose a sender name. Only the UI token can approve, merge or change limits.
- Tokens are stored hashed, never logged, and removed from command environments.
- No changes to your global Claude, Codex or Antigravity settings. Claude gets `--mcp-config`, Codex gets `-c` overrides plus an environment variable, Antigravity gets a private folder per agent in the hub's data folder.
- Text from other agents is labelled as untrusted in each prompt.

## Terminal UI

Added 2026-12-26 at the owner's request: a terminal interface like existing agent CLIs, alongside the web UI.

- `hub` in a project folder opens the interactive session. It attaches to the running hub, or starts one in the background.
- Closing it leaves agents working. `hub stop` stops the hub. It refuses while a turn or command is running, unless you add `--force`.
- Both interfaces use the same HTTP and WebSocket API through `src/client/`. Neither has a feature or rule of its own on the server.
- Layout: the room feed scrolls in the terminal's normal history; a status line shows each agent, who has the turn, usage limits and pending approvals; one row per working agent above it gives its current step and time; the input box sits at the bottom.
- At the end of a turn the feed shows one entry: the agent's own account of the work, and how many steps and commands it took. A line per command appears only for approvals and background commands. `/logs` and `/run` show the rest. The account is not stored as a message, so after reopening the interface only messages are listed.
- What the owner typed is white on dark graphite.
- Plain text is answered by one agent, `@all` by every agent, and `@claude`, `@codex` or `@agy` at the start by that agent.
- An approval shows the agent, folder and exact command. `y` approves once, `n` denies, `a` always allows that exact command. It appears only while the input box is empty, and ignores keys for its first 500 ms, so typing can't approve by accident.
- Control characters in agent text and command output are removed before display, so output can't fake an approval prompt or change the terminal.

| Command | Does |
|---|---|
| `/goal <text>` | Set the goal and start |
| `/agents`, `/tasks`, `/runs` | List them |
| `/run <id>` | Follow one command's output; Esc goes back |
| `/pause`, `/resume`, `/stop <agent>` | Control work |
| `/remove <agent>` | Take an agent out of the room. Its messages stay, and its name is free |
| `/logs [agent]` | Every step and command of an agent's latest turn |
| `/terminals` | Fill the window with one pane per working agent |
| `/level <agent> <level>`, `/model <agent> <model>` | Change an agent's level or model |
| `/assign <task> <agent>` | Choose the agent for the next stage yourself |
| `/usage` | Usage limits of every agent, with reset times |
| `/notes [file]` | Read the shared notes |
| `/merge` | Show finished and unfinished tasks, then ask before merging |
| `/add <agent>`, `/check <agent>` | Add an agent; test it and set its control label |
| `/connect` | Show how to join a session you open |
| `/web` | Open this room in the browser |
| `/help`, `/quit` | Help; close the interface |

The hub goes on after the window closes, so it can still run earlier code after an update. `GET /api/status` carries an id of the server's code; `hub`, `hub web` and `hub app` compare it with the files and restart the hub if nothing is running in it.

For scripts: `hub status --json`, `hub send @claude "text"`, `hub stop`. When output isn't a terminal, `hub` prints help and exits instead of drawing.

Built with `ink` (React for terminals), approved by the owner on 2026-12-26.

## Review focus

Inputs most likely to break it, each with a test in the phase that owns the code:
1. Project folder with spaces or no commits yet: the first works, the second gives a clear message (Phase 3).
2. Codex app update moves `codex.exe`: found again on the next turn (Phase 2).
3. Agent CLI signed out or over its quota: agent pauses with the reason and no retries (Phase 2).
4. Command printing endless output: stored output is capped at 5 MB and the UI stays responsive (Phase 3).
5. Second hub started by mistake: exits, naming the port and leaving the first alone (Phase 1).

## Verification

- `npm run typecheck`, `npm test` and `npm run build` pass before every commit. Independent checks run at the same time.
- Automated tests use the fake agent, so they need no login and cost nothing.
- Live tests with the three real agents are run by hand and **use your subscription quota**, so I keep them short.
- Final end-to-end check in a throwaway sample repo:
  1. Ask for a small feature. One agent plans it, another builds, a third reviews and tests.
  2. Confirm `npm install` waits for approval and `npm test` doesn't.
  3. Kill the hub mid-task, restart, and confirm the work finishes with nothing lost or done twice.
  4. Connect a session you opened and have it complete a task.
  5. Merge from the UI and confirm the project's tests pass.

