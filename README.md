# Agent Hub

A local Windows app that puts coding agents from different companies in one room. You set a goal. One agent plans, another builds, a third reviews and tests. You approve risky commands and merge the result.

![An agent waits for approval to run a command](docs/images/approval.png)

- **Any agent.** The hub starts Claude Code, Codex, Antigravity and agents that speak the Agent Client Protocol, such as OpenCode. Anything else that can use MCP or run a command can join from its own window, IDEs included.
- **One project folder, one turn.** Only the agent whose turn it is may change files. The others read. Each turn's work becomes one commit under that agent's name.
- **Plan first.** Every task is planned before it is built. Stronger models get the major work, smaller ones the light work.
- **Shared terminal.** Everyone sees every command and its output. A dev server passes to the next agent when its own can't go on. A short list of safe commands runs at once, the rest wait for your click.
- **Shared notes.** Decisions, risks, questions and findings are kept in `.hub/`, each entry with the agent's name and the time.
- **Usage limits** of every agent that reports them, with reset times.
- **Two interfaces:** in the terminal and in the browser.

## Set up

You need Windows 11, [Node.js](https://nodejs.org) 26 or newer, Git, and at least one coding agent that you are signed in to.

```powershell
npm install
npm run build
npm run setup   # makes "hub" work in every folder; it asks first
```

## Use

In a project folder that is under Git and has at least one commit:

```powershell
hub             # opens the room for this folder, and starts the hub if needed
```

```
/add claude     adds an agent (see /add for the ones on this PC)
/check claude   tests the agent and sets its control label, with a few short model turns
/goal Add a discount code to the cart, with tests
/web            opens the same room in the browser
/merge          puts the finished work on your branch
/help           everything else
```

Closing the window leaves the agents working. `hub stop` stops the hub. Your branch changes only when you merge.

![Tasks move from plan to done](docs/images/tasks.png)

**Connect a session you opened yourself**, in an IDE or a terminal: use `/connect <name>`, or **Add agent** in the browser, and follow the steps it shows. The hub can't wake such a session, so you prompt it when there is work.

**Keep tool files out of Git's sight.** Some tools write into the project while they work, for example a Claude Code hook that keeps a file in `.claude/`. The hub sees that as an outside change and pauses the room. Add such files to `.gitignore`.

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
| [reports](reports/README.md) | What was built, step by step, with real results |

## Measured

All on one PC, on 2026-12-26.

| What | Result |
|---|---|
| Automated tests, with fake agents | 793 of 793 pass |
| A real hub killed 20 times during work | No message lost, no work accepted twice, no command run twice, one commit per task |
| Agent check: Claude Code 2.1.358, Codex 0.167.0-alpha.3.2, Antigravity 1.6.4 | All pass all 6 steps as **Hub-controlled** |
| Agent check: OpenCode 2.6.7 | **Own permissions** as it comes, **Hub-controlled** with the setup in `docs/agents.md` |
| Two tasks by real agents (Claude, Codex, Antigravity), hub killed during the first build | Both done and merged with one commit each |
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

## Develop

```powershell
npm run build   # checks types and builds the web interface
npm test        # uses fake agents only: no sign-in, no cost
```
