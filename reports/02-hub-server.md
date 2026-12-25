# 02: Hub server

2026-12-26. Completes Phase 1.

## Result

The hub now runs as a program (`npm start`). Agents can connect to it, read the room, exchange messages and take tasks through planning, building, review and testing. There is no interface yet, and the hub doesn't start agents by itself yet.

## Changes

| File | What it does |
|---|---|
| `src/server/http.ts` | Web address for interfaces (`/api`, `/ws`) and agents (`/mcp`) |
| `src/server/mcp.ts` | Ten tools agents use, such as `hub_claim_task` and `hub_submit_plan` |
| `src/server/main.ts` | Starts and stops the hub, and frees tasks from agents that went quiet |
| `src/server/tasks.ts` | Planner stage; one task per agent; tells you when no agent can take a stage |
| `src/server/rooms.ts` | Several roles per agent; goal can change; resuming resets the limits |
| `src/shared/types.ts`, `migrations.ts` | Matching data changes; old adapter types removed |
| `package.json` | `npm start`; `node-pty` 1.1.0 (MIT, Microsoft) for the shared terminal |

## Architecture

```
 Interfaces (planned)                Agents
   /api   /ws                         /mcp
     |     |                            |
 +---+-----+----------------------------+---+
 | http.ts: 127.0.0.1 only                  |
 | checks Host, Origin and token first      |
 +---+-----+----------------------------+---+
     |     |                            |
     |  events, in order            mcp.ts: 10 tools
     |     |                            |
 +---+-----+----------------------------+---+
 | rooms     messages     tasks             |
 +------------------+-----------------------+
                    |
              SQLite database
```

Task flow:

```
 open -> planning -> ready -> in_progress -> review -> testing -> done
  ^                    ^                       |          |
  |                    +---- changes ----------+----------+
  +------- plan is wrong ----------------------+----------+
```

## Checks

- Build passed and 128 of 128 tests passed, on a clean copy of the project.
- A real MCP client completed create, claim, plan, submit, review and test.
- The real program listened only on 127.0.0.1, refused a second copy on the same port, and stopped cleanly with Ctrl+C.
- 14 deliberate breaks were tried. 13 were caught at once; a check was added for the last one.

## Problems and limits

- Two bugs were found and fixed: refused connections kept the hub from closing, and healthy viewers were cut off during a burst of events.
- `hub_submit_work` takes a commit hash from the agent until folder turns are built.
- Not tried yet: a real agent product on `/mcp`, or a real browser on `/ws`.

## Next

Shared notes, usage limits and folder turns.
