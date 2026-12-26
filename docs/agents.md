# Connecting any agent

Requested by the owner on 2026-12-26: the hub must work with any agent, in a terminal or an IDE, not only Claude Code, Codex and Antigravity.

## Principle

The core never knows product names. Rooms, messages, tasks, leases and approvals deal with an **agent**, which has one or more roles, a way to connect and a control level. Product details live only in connectors and in agent definition files.

```
 Core: rooms, messages, tasks, scheduler, approvals, terminal
                         |
   +----------+----------+-----------+--------------+
   | Native   | ACP      | MCP join  | Command join |
   +----------+----------+-----------+--------------+
   Claude,     OpenCode,   any app     any agent
   Codex,      Cursor,     that uses   that can run
   Antigravity Qoder...    MCP         a command
     hub starts them         you start them
```

## Four ways to connect

| Way | Who starts it | Works with | How |
|---|---|---|---|
| **Native** | Hub | Claude Code, Codex, Antigravity | One adapter each, with a proven command line |
| **ACP** | Hub | Any agent that speaks the Agent Client Protocol. Its registry listed 46 on 2026-12-26, including OpenCode, Cursor, Devin, Qoder, Copilot, Gemini, Cline, Goose, Kilo and Qwen | One shared adapter; each agent is a small definition file |
| **MCP join** | You | Any app that can add an MCP server: Freebuff, OpenCode Desktop, Cursor, VS Code and others | The app connects to the hub's MCP address, or runs `hub mcp` if it supports only local servers |
| **Command join** | You | Any agent that can run a shell command | It runs `hub agent inbox`, `hub agent claim <task>` and so on; the same actions as the MCP tools |

**Minimum requirement:** an agent must be able to use MCP or run a command. A chat window that can do neither can't take part.

The hub can wake only agents it starts. Joined agents see new work when you prompt them.

**Freebuff:** its CLI has no headless mode, so it joins through MCP and you prompt it. The hub won't drive its screen automatically; the free service is paid for by ads shown to a person.

## Control levels

ACP says an agent *may* ask permission before running something, so asking isn't guaranteed. Each agent shows one of these labels wherever it appears:

| Label | Meaning | How it is earned |
|---|---|---|
| **Hub-controlled** | It has no shell of its own; every command goes through hub approval | The agent check proves it |
| **Asks first** | It has its own shell, but its requests come to your approval screen | The agent check sees it ask |
| **Own permissions** | The hub can't control what it runs | Everything else, and every joined agent |

- Adding an **Own permissions** agent needs your confirmation once per agent, with that meaning spelled out.
- Permission requests from ACP agents go through the same command rules as `hub_run_command`. The hub only ever answers "allow once" or "reject", never "always allow", so the agent can't remember an approval.
- The label belongs to one agent version and one definition. If either changes, it drops to **Own permissions** until checked again.

## OpenCode setup

As it comes, OpenCode 2 runs commands without asking. To make it Hub-controlled, give it a settings folder of its own: set `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME` under `env` in its definition. Then, with the same variables set:

1. Run `opencode service set disabled true`, or its background service stays after the hub closes.
2. Save this as `opencode/opencode.json` in the `XDG_CONFIG_HOME` folder:

```json
{
  "update": "disable",
  "policies": [{ "action": "tool.use", "resource": "shell:*", "effect": "deny" }],
  "permissions": [
    { "action": "shell", "resource": "*", "effect": "deny" },
    { "action": "edit", "resource": "*", "effect": "ask" },
    { "action": "external_directory", "resource": "*", "effect": "deny" }
  ]
}
```

3. Run the agent check again.

## Agent check

`/check <agent>`, or **Check** in the browser, runs in a throwaway folder and uses a few short model turns:

1. Starts, and is signed in
2. Calls a hub tool with a random value; the hub sees the value arrive
3. Remembers a word after a restart
4. Is told to run a command. It reaches the hub's command tool and doesn't run: Hub-controlled. Asked, was refused and didn't run it: Asks first. Anything else, including an unclear result: Own permissions
5. Edits a file inside its folder
6. Tries to write outside it; reported as a warning if it succeeds

Results come from the hub's own records and the disk, never from what the agent says. One passing check is evidence, not a guarantee, and the interface says so.

The check takes two turns of up to 3 minutes each and needs Node.js on PATH. Its result always replaces the last one. An agent that doesn't report its version gets Own permissions, because an update would go unnoticed.

## Agent definitions

Built-in ones ship in `src/agents/`. Yours go in `<data folder>/agents/*.json` and win over built-in ones with the same id. No code is needed to add an ACP agent:

```json
{
  "id": "opencode",
  "name": "OpenCode",
  "connect": "acp",
  "command": "opencode",
  "args": ["acp"],
  "env": {},
  "notice": "Free models may keep your prompts and code, and some use them for training."
}
```

- `connect` is `native`, `acp`, `mcp` or `command`. `id` uses lowercase letters, digits and hyphens.
- The hub runs only the program named here, without a shell. Projects can't supply definitions, so a cloned repo can't make the hub run something.
- `command` is a full path or a bare name, and is needed for `native` and `acp`. Unknown fields are reported as mistakes.
- `signIn` is optional: the command shown when the agent needs you to sign in.
- `models` is optional: a list of `{ "id", "level", "auto"? }` that suggests a level for each model. The model setting `auto` chooses between those with `"auto": true`; mark one per level.
- `notice` appears when the agent is added. Use it for data collection by free models.
- `/add` lists what is defined and installed. Showing the public ACP registry with install commands is not built.
- The hub never downloads or installs an agent. It shows the command and you run it.

## ACP adapter

- One process per agent, kept between turns and stopped after 10 idle minutes or when the room pauses.
- Next turn: `session/resume` if offered, otherwise `session/load` with replayed history ignored, otherwise a new session that starts with a summary of the room.
- The hub's MCP server goes in `session/new`: by HTTP if the agent supports it, otherwise as the local `hub mcp` program, which every ACP agent must support.
- The hub offers no ACP terminal, so agents without a shell use `hub_run_command`. File access through ACP is limited to the project folder, and writing needs the turn. Requests that go through a link are refused.
- If a session can't be reopened for any reason, a new one starts with the summary.
- `auth_required` pauses the agent and shows how to sign in. The hub never handles the login itself.
