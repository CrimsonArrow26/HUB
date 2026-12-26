# 16. Agents and IDEs you open yourself (Phase 5)

2026-12-26

## What it does

Any agent can join a room, even one the hub can't start. `/connect <name>` in the terminal, or `POST /api/rooms/:id/agents` with `mode: "joined"`, returns setup steps for three ways in:

1. **An app with MCP settings** (most IDEs): a local server entry to paste.
2. **Claude Code or Codex:** one command for PowerShell.
3. **An agent that can only run commands:** a sentence to paste, and the hub's tools as commands.

## Changes

| File | Change |
|---|---|
| `src/server/join.ts` | Issues a token in a file of its own (`<data>/sessions/<agent>.json`) and writes the steps. The steps show the file, never the token |
| `src/cli/mcp-bridge.ts` | `hub mcp`: a local MCP server that passes everything to the hub. While the hub is off it offers one tool that says so, and tells the app when the full list is back |
| `src/cli/agent.ts` | `hub agent <command>`: all 19 tools as commands. `--file -` reads text from standard input, `--json` prints one line, refusals go to stderr with exit code 1 |
| `src/cli/connection.ts` | Reads the session and refuses any address that isn't this PC |
| `src/server/rooms.ts`, `mcp.ts`, `main.ts` | A joined agent is **away** until its first call and after 2 minutes of silence, with the reason "Waiting for you to prompt it". Work isn't offered to it then |
| `src/server/http.ts` | `/api/agents/:id/connect` gives new steps and `/disconnect` revokes the token. Adding a joined agent returns `join` instead of a bare `token` |
| `src/server/services.ts` | Agents connected through ACP that can't use MCP over HTTP now get `hub mcp` |

## How it fits

```
IDE ──stdio──► hub mcp ─┐
Agent that runs commands ──► hub agent … ─┼─ MCP over HTTP, the session's own token ──► hub
Claude, Codex, … started by the hub ──────┘
```

There is one set of tools and one set of rules. The bridge and the commands add none of their own, so a joined session meets the same leases, folder turns and approvals.

## Checked

On a real hub with a sample project, no model involved:

- One session using only commands and one using `hub mcp` took a task from plan to done: plan (with quotes and line breaks from standard input), build, approval, commit, review, test.
- An unknown task gives a clear message on stderr and exit code 1.
- `npm run build` passes. **Automated tests were not run**; they are listed for the next merged run.

## Not proven, and limits

- No real IDE has been connected yet. That needs its window, so it is left for you.
- The hub can't wake a session you open, or see what it does outside the hub. It is always labelled Own permissions.
- A session file is readable by any program running as you.
