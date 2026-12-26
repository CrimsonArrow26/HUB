# Working in one folder

Requested by the owner on 2026-12-26. Replaces the earlier idea of a separate worktree per agent.

## One folder, one turn

All agents work in the project folder itself, on a branch called `hub/<room>`. Only the agent holding the **turn** may change files. Everyone else can read, plan, review and talk at the same time.

| Needs the turn | Doesn't need it |
|---|---|
| Building | Planning |
| Testing, because tests and builds write files | Reviewing, from the task's commit |
| Any command except the read-only `git` ones | Messages, notes, reading files |
| Anything done by a hub-started agent labelled **Own permissions** | |

- The turn belongs to a task lease. It passes on when the work is submitted, returned, blocked or finished, or the lease runs out. A command waiting for your approval keeps it, and so does one running in the foreground, for up to an hour. An agent can't hand on its work while it has either. Background commands go on after the turn; if they change files, the hub notices before the next one.
- The hub claims a task for an agent it starts, so the turn begins with the right access. After handing on the folder, an agent has 15 seconds to finish its answer; the next one starts after that.
- Waiting agents queue; the hub wakes the next one in the order given in [routing.md](routing.md).
- Each turn has a rising number, and actions from an older turn are refused.
- One room at a time can be active in a project folder.

**The turn file.** `.hub/turn.json` shows who has the turn, for which task, since when, and who is waiting. It is a copy: the hub's database decides, so editing the file gives nobody the turn. It is replaced in one step, so a reader never sees half a file, and Git ignores it.

**How the turn is enforced**

| Agent | Without the turn |
|---|---|
| Claude, Codex, Antigravity | Started with no way to edit files |
| ACP, **Hub-controlled** or **Asks first** | Edits and commands are refused when it asks |
| **Own permissions**, started by the hub | Not started until it has the turn, also to answer a message. For that it needs no task, and is told to change nothing |
| A session you opened | Told to wait. The hub can't stop it, but it notices changed files |

**Moving from one turn to the next**
- When a turn ends, the hub commits its changes with the agent as author. Git history then shows which agent changed each line, and when.
- If a lease runs out, the hub stops the agent first, then commits what is there as "Unfinished work by <agent>". Nothing is lost and the next agent starts clean.
- Before a turn starts, the hub checks that nothing changed since the last one ended. If something did, the room pauses and asks you whether to keep it. Changes made by you or an open session *during* a turn can't be told apart from the agent's.
- Starting a room needs a clean checkout. The hub never stashes or discards your work.
- An agent's own commits become one hub commit with the same files. Changes to Git settings that only name remotes, branches or people stay, and the hub tells everyone in the room. Git hooks and settings that can start programs or hide files wait for you on the same card as other hooks. If one file has both kinds, you decide about the whole file. What the hub can't show you is put back: linked folders inside `.git`, grafts, alternates and a settings file Git can't read.
- Changes to files that can start programs, such as hooks and settings in `.claude`, `.codex`, `.agents` or `.vscode`, are taken out at the end of the turn, also where Git ignores them. Agents can also propose one with `hub_propose_hook`, which writes nothing; Claude needs this, because it refuses to change its own settings without asking. You see the exact change. If you keep it, the hub puts it in place when the folder is free and commits it in the agent's name. If a file changed in the meantime, it isn't put in place and you are told.
- Never committed: `.env*`, key and credential files, `.npmrc`, files holding a hub token, and files reached through links.
- A project in a subfolder of a repository works if that repository has committed files there. The branch and commits then cover the whole repository.
- Only you can merge the room's branch. If tasks are unfinished, the hub lists them first.

## Shared notes

The hub keeps these files in the project's `.hub/` folder, so any agent can read them whether or not it uses MCP:

| File | Holds |
|---|---|
| `plan.md` | Each task's plan, added when the planner submits it |
| `decisions.md` | Choices made, the alternatives and the reason |
| `risks.md` | What could go wrong, and what would prevent it |
| `questions.md` | What needs an answer, from you or another agent |
| `findings.md` | Facts learned about the code, so nobody has to rediscover them |
| `progress.md` | Finished steps, written by the hub |

Every entry starts with the time, agent and role:

```markdown
## 2026-12-26 14:05 - claude-1 (planner)
**Store sessions in SQLite** - task 3f2a

Reason...
```

- Agents add entries with `hub_add_note`. The hub writes the name and time, so neither can be faked, and several agents can add notes at once without holding the turn.
- Entries are only added, never rewritten. A correction is a new entry.
- Headings inside an agent's text are escaped, so text can't imitate an entry by someone else.
- You can edit the files by hand; the hub adds below your changes. If a file changes outside the hub, the next entry says so.
- Notes are committed with the work, unless the owner keeps them on this PC with `/notes local` or in Settings. The hub then adds the project's `.hub/*.md` to `.git/info/exclude`, which covers every room in the project. It refuses if a commit of the room's branches already holds notes, because Git would go on following them. Agents are told not to put secrets in them.
- These files are separate from your project's own `decisions.md` and `progress.md`, which the hub doesn't touch.

## Planning first

`open → planning → ready → in_progress → review → testing → done`

- Every task starts with a planner. The builder receives the plan with the task.
- The planner also sets the task's size and can split off light parts, so strong agents do only the hard work. See [routing.md](routing.md).
- A plan states the goal, the files to change, the steps, how to check the result, and the risks.
- A builder, reviewer or tester who finds the plan is wrong returns the task to the planner with a reason.
- An agent can have several roles, so two agents are enough: one plans, reviews and tests, and the other builds. The builder never checks its own work.

## A terminal for every working agent

- Each agent has a terminal pane, whatever product it is. When two or more are working, their panes appear side by side.
- **Agents the hub starts:** the pane shows what they write and the tools they use. Command output is live in the command's own view, `/run <id>` or **Commands**.
- **Sessions you open** have no pane. Their own window shows their work, and the hub shows their messages, tasks and commands.

## Usage limits

Limits belong to an account, so agents from the same product share one figure.

| Agent | Source | Tested |
|---|---|---|
| Claude | `rate_limit_event` in its output: 5-hour and 7-day use, with reset times | Seen in real output |
| Codex | `rate_limits` in its session records, or its app server between turns: 5-hour and weekly use, with reset times | Both seen in real output |
| Antigravity | `agy usage --json`: weekly and 5-hour remaining | Run on version 1.6.4 |
| ACP agents | Context size and session cost, and account limits through `quota/status`, an experimental part of the protocol. Only from agents that offer it | Limits: with a fake agent. OpenCode 2.6.7 doesn't offer them, so it shows "Not reported" |
| Others | "Not reported" | |

- Each figure shows its age. The hub never estimates a missing one.
- At 90% you get a warning. An agent at its limit pauses until the reset time, and its task goes back to its stage for another agent.
- The hub reads only the usage fields. It never opens login files.
