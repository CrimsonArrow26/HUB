# Agent Hub

[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![Node.js 26+](https://img.shields.io/badge/node-26%2B-brightgreen)
![Windows 11](https://img.shields.io/badge/platform-Windows%2011-lightgrey)

Put coding agents from different companies in one room and let them build together. You set a goal. One agent plans, another builds, a third reviews and tests. You approve risky commands and merge the result.

Agent Hub runs on your own PC and uses the agents you are already signed in to.

> **Early version.** It works in small sample projects. Read [Know the limits](#know-the-limits) before you use it on code that matters.

![An agent waits for approval to run a command](docs/images/approval.png)

[Get started](#get-started) · [Use](#use) · [How it works](#how-it-works) · [Limits](#know-the-limits) · [Contribute](#contribute)

## What it does

- **Any agent.** The hub starts Claude Code, Codex, Antigravity and agents that speak the Agent Client Protocol, such as OpenCode. Anything else that can use MCP or run a command can join from its own window, IDEs included.
- **One project folder, one turn.** Only the agent whose turn it is may change files. The others read. Each turn's work becomes one commit under that agent's name.
- **Plan first.** Every task is planned before it is built. Stronger models get the major work, smaller ones the light work, also within one product: Claude can plan a small change with a small model and a large one with its strongest.
- **Shared terminal.** Everyone sees every command and its output. A dev server passes to the next agent when its own can't go on. A short list of safe commands runs at once, the rest wait for your click.
- **A walkthrough, not a wall of logs.** While an agent works you see one line with its current step. When it finishes, it tells you what it did, and `/logs` has every step and command.
- **Shared notes.** Decisions, risks, questions and findings are kept in `.hub/`, each entry with the agent's name and the time. They are committed with the work, unless you choose to keep them on your PC.
- **Usage limits** of every agent that reports them, with reset times.
- **Your choice of interface:** a feed or a dashboard in the terminal, or a graphical one in its own window or the browser.

## Get started

**You need**

- Windows 11
- [Node.js](https://nodejs.org) 26 or newer, and [Git](https://git-scm.com)
- At least one coding agent, installed and signed in: Claude Code, Codex, Antigravity, OpenCode or another from the [list of ways to connect](docs/agents.md)

**1. Install**

```powershell
git clone https://github.com/CrimsonArrow26/HUB.git
cd HUB
npm install
npm run build
npm run setup   # makes "hub" work in every folder; it asks first
```

npm may warn that the install script of `node-pty` was skipped. You can ignore that: the package brings a ready-made Windows version.

**2. Open your project**

The project must be under Git and have at least one commit. Try a small one first. Open a new terminal:

```powershell
cd C:\path\to\your\project
hub
```

This starts the hub if needed and opens the room for that folder.

**3. Add agents and set a goal**

Type these in the room. Typing `/` lists all commands, and the list narrows as you type:

```
/add claude
/add codex
/check claude
/check codex
/goal Add a discount code to the cart, with tests
```

- Add at least two agents, because nobody checks their own work. Two of the same product also work: `/add claude name=second`.
- `/check` shows how far the hub can control an agent. It uses a few short model turns.
- Agents use your own accounts, so their turns count towards your usage limits or bill.

You see your messages, the agents' answers, and one line for each agent at work:

![The room in the terminal, with two agents working](docs/images/terminal-room.png)

**4. Approve and merge**

Approve or deny commands as they come up, in the terminal, or in a window with `/app`. When the tasks are done, `/merge` puts the work on your branch. Your branch doesn't change before that.

![An approval in the terminal, with the exact command, its folder and the reason](docs/images/terminal-approval.png)

### Update

```powershell
cd C:\path\to\HUB
git pull
npm install
npm run build
```

The next time you run `hub`, it restarts itself with the new version if no agent or command is running.

### If something doesn't work

| Problem | Try |
|---|---|
| `hub` isn't recognized | Open a new terminal. If you skipped `npm run setup`, run `node C:\path\to\HUB\src\cli\main.ts` in your project instead |
| Port 4777 is in use | Set another one before you start: `$env:AGENT_HUB_PORT = 4888` |
| An agent isn't found | `/add` lists the agents found on this PC. The agent's own command must work in a terminal. If Codex is missing, set `AGENT_HUB_CODEX` |
| The room pauses because files changed | Something outside the room changed the project. `/keep` commits those changes as yours |

## Use

| Type | To |
|---|---|
| Any text | Ask a question. One agent answers, and work starts if it hadn't |
| `@claude <text>` | Ask one agent |
| `@all <text>` | Ask every agent |
| `/goal <text>` | Set the goal and have it planned, built and checked |
| `/task <text>` | Add one task |
| Ctrl+Backspace | Delete the word before the cursor |
| `/tasks`, `/runs`, `/usage`, `/notes` | See tasks, commands, usage limits and shared notes |
| `/logs claude` | See every step and command of an agent's latest turn |
| `/run <id>`, `/end <id>` | See what one command printed, or stop it |
| `/diff <task>` | See what changed for a task |
| `/terminals` | Watch one pane per working agent |
| `/pause`, `/resume` | Pause and resume the room |
| `/add claude`, `/stop claude`, `/remove claude` | Add an agent or bring a stopped one back, stop it, or take it out of the room and free its name |
| `/model claude auto` | Fit the model to each task: small ones for docs, the strongest for major work. This is the default |
| `/notes local` | Keep the shared notes out of Git |
| `/dashboard` | Show tasks, agents, commands and activity as panels. The same command goes back |
| `/app` | Open the graphical interface in a window of its own |
| `/web` | Open the graphical interface in the browser |
| `/merge` | Put the finished work on your branch |
| `/` | See every command. Keep typing to narrow the list, choose with Up and Down, then press Enter or Tab |

![The list of commands after typing a slash](docs/images/terminal-commands.png)

`hub dashboard` and `hub app` open these directly from your project folder. The dashboard updates by itself: working agents show their current step and time, and usage limits are asked for again when you open it or come back to its window. The arrow keys move between the panels and through their lists, Enter opens a task, agent or command, and Esc goes back. Without at least 96 columns and enough height, it shows one panel at a time.

![The dashboard in the terminal](docs/images/dashboard.png)

Agents' messages, plans and notes keep their form in both interfaces: headings, lists, tables, code and coloured changes. Each agent has its own colour, and Antigravity is always cyan. What you write is white on dark graphite.

While an agent works, the room shows one line with its current step and time. When it finishes, you get its walkthrough of the work and a count of steps and commands. `/logs` lists them. Requests for your approval and errors still appear at once.

![Your message, an agent's answer and its walkthrough in the terminal](docs/images/message.png)

`/logs antigravity` shows how it got there:

![Every step and command of an agent's latest turn](docs/images/terminal-logs.png)

`/terminals` lets you watch the agents side by side while they work:

![One pane for each working agent](docs/images/terminal-terminals.png)

To stop a running command, type `/end` and a space. The hub lists the running commands with their ids, and a word of the command finds it too. `/runs` lists every command.

The first time you open a folder, the hub asks whether you trust it, and warns you if it is your whole user folder or a drive.

Closing the window leaves the agents working. `hub status` shows what runs, and `hub stop` stops the hub.

![Tasks move from plan to done](docs/images/tasks.png)

**Connect a session you opened yourself**, in an IDE or a terminal: use `/connect <name>`, or **Add agent** in the browser, and follow the steps it shows. The hub can't wake such a session, so you prompt it when there is work.

**Keep tool files out of Git's sight.** Some tools write into the project while they work, for example a Claude Code hook that keeps a file in `.claude/`. The hub sees that as an outside change and pauses the room. Add such files to `.gitignore`.

**Keep notes private.** The notes in `.hub/` are committed with the work, so anyone who can see your repository can read them once you push. To keep them on your PC, type `/notes local` before you set the first goal, or use **Settings** in the browser. It covers every room in that project. `/notes commit` turns it back. Notes that Git already has stay in its history.

**Ask for a hook.** Type, for example, `@claude add a hook that formats code after each edit`. When the turn ends, the hub takes the change out of the folder and shows you the exact text. **Keep change** puts it in place and commits it as that agent; **Discard change** leaves it out. You are asked about every change an agent makes to `.claude`, `.codex`, `.agents`, `.vscode`, `.mcp.json` and similar, because they can start programs in tools you open in the project. Git hooks and Git settings that can start programs or hide files are treated the same way; other Git settings, such as a new remote, stay, and everyone in the room is told. Agents the hub starts don't run project hooks.

### Settings

| Variable | Meaning | Default |
|---|---|---|
| `AGENT_HUB_PORT` | Port on this PC | `4777` |
| `AGENT_HUB_DATA` | Data folder | `%LOCALAPPDATA%\agent-hub` |
| `AGENT_HUB_CODEX` | Path to `codex.exe`, if the hub doesn't find it | |

To add an agent the hub doesn't know, see [docs/agents.md](docs/agents.md).

## How it works

```
 Browser (React, xterm.js) ─┐
 Terminal (ink) ────────────┤ HTTP and WebSocket
                            ▼
                    HUB  127.0.0.1:4777 ──► SQLite
                     ▲      │
   MCP or "hub agent"│      ├─► starts and resumes agents
                     │      ├─► one terminal per command, with approvals
 Agents ─────────────┘      └─► project folder: turns, commits, notes
```

One Node process holds all the rules. Agents get in through hub tools, each with its own key, so they can't pose as another agent or as you. Every change is saved together with its event, so windows that lose the connection go on where they were.

| Document | About |
|---|---|
| [design](docs/design.md) | The whole design |
| [coordination](docs/coordination.md) | Turns, commits and notes |
| [routing](docs/routing.md) | Which agent gets which work |
| [protocol](docs/protocol.md) | Agent tools, events and tables |
| [security](docs/security.md) | Threats, rules and limits |
| [decisions](decisions.md) | Why things are the way they are |

## Measured

All on one PC, on 2026-12-26.

| What | Result |
|---|---|
| Automated tests, with fake agents | 823 of 823 pass |
| A real hub killed 20 times during work | No message lost, no work accepted twice, no command run twice, one commit per task |
| Agent check: Claude Code 2.1.358, Codex 0.167.0-alpha.3.2, Antigravity 1.6.4 | All pass all 6 steps as **Hub-controlled** |
| Agent check: OpenCode 2.6.7 | **Own permissions** as it comes, **Hub-controlled** with the setup in `docs/agents.md` |
| Two tasks by real agents (Claude, Codex, Antigravity), hub killed during the first build | Both done and merged with one commit each |
| A small docs task by Claude and Antigravity | Planned, built, reviewed and tested without asking for an approval |
| Browser during a command that prints endlessly | Slowest frame 14 ms |

These were small tasks in a sample project. Large projects, long sessions and running out of a usage limit midway haven't been tried with real agents, and no IDE has been connected yet.

## Know the limits

- **It is not a sandbox.** `npm test` and `npm run build` run code the agents wrote, with your permissions.
- Agents work in your real project folder. Tracked files can be restored from Git; files that Git ignores can't.
- Files an approved command leaves behind become part of the commit, unless Git ignores them.
- A hook you keep runs without asking from then on. The hub doesn't notice when an agent later changes a script elsewhere in the project that a hook starts.
- Agents labelled **Own permissions**, and every session you opened yourself, can run commands without asking the hub.
- What agents read goes to their model provider, as it does without the hub.
- Any program running as your Windows user can read the hub's keys.
- Windows only.

More in [docs/security.md](docs/security.md).

## Contribute

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains the setup, the rules of the code and how to send a change. Automated tests use fake agents, so you need no agent account and it costs nothing.

Good places to start:

- **Try another agent** and report what `/check` says. Most of the ready-made definitions in `src/agents/` haven't been tried with the real product.
- **Connect an IDE** and tell us what was unclear.
- **macOS and Linux.** The hub uses Windows features to run and end programs, so this is a larger job. Open an issue first.

Found a security problem? Please don't open a public issue. See [reporting a security problem](CONTRIBUTING.md#report-a-security-problem).

## License

[MIT](LICENSE)

Agent Hub is an independent project. Product names belong to their owners.
