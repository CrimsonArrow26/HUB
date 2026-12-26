# 14: Everything connected

2026-12-26. Phases 2, 3 and 4: the parts now run as one hub.

## Result

`npm start` now runs a complete hub. Add agents and a task, start the room, and the hub plans, builds, reviews, tests and merges by itself, stopping for your approval where needed. This is tested with stand-in agents that use the real tools, commands and git. **No real agent has run through it yet**, and there is no screen: everything goes through the API.

## Changes

| File | What changed |
|---|---|
| `src/server/services.ts` | New. Makes the parts that may exist only once and connects them |
| `src/server/mcp.ts` | Seven more tools: list, read and search files, read a diff, run a command, read or stop one. Handing on work now saves it in git |
| `src/server/http.ts` | Start, close, keep and merge a room; approve commands; watch, type into and stop them; pause, stop and resume agents; check and confirm products |
| `src/server/main.ts` | Starts agents, looks after them every 30 seconds, asks for usage every 5 minutes |
| `src/server/folder.ts` | The two fixes under Problems |
| `src/server/tasks.ts`, `scheduler.ts` | Work without file changes can be handed on; an agent's commands end before its files are saved |
| `tests/hub.test.ts` | New. The whole flow, and a restart in the middle of a build |

## Architecture

```
 you ── API ──┐                      ┌── Claude, Codex, Antigravity
              │                      ├── any ACP agent, such as OpenCode
              ▼                      │
     rooms, messages, tasks ──► scheduler ── starts turns
              ▲                      │
              │                      ▼
 agents ── MCP tools ──► folder turn ── git commits on hub/<room>
              │
              └──► command rules ─► your approval ─► shared terminal
```

- An agent the hub started gets its task and the folder before its turn. A session you opened asks for them, and is told to wait if another agent has the folder.
- A call that would be refused, for example with an old lease, is refused before the folder is handed on.
- Agents you add for the hub to start get no token through the API. The hub gives them one when it starts them.

## Checks

- Build passes.
- Full test suite: 741 of 741, in 36 seconds.
- Runs before that: 733 of 741, then 740 of 741. See Problems.

## Problems

| Found | Fix |
|---|---|
| A tester who changed nothing still got a commit in their name, holding only the hub's notes | Notes wait for the next real commit |
| Reviewers got the hub's notes in every diff, which costs tokens | Left out of diffs |
| Six tests took longer than 5 seconds when all ran at once | Half as many at a time, 30 seconds each |
| A redaction test sometimes waited for ever: its test program counted two quick key presses as one | Test program fixed; the hub was right |

## Limits

- `npm run deploy` in the test wrote a file, and that file became part of the builder's commit. Anything an approved command leaves behind is saved this way unless git ignores it.
- Joined sessions have no connect command yet. That is phase 5.

## Next

One short run with real agents, then the connect commands, the terminal interface and the web interface.
