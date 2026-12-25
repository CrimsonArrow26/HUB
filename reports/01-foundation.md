# 01: Foundation

2026-12-26. Covers commits up to `69c1470`.

## Result

The base of the hub is built and tested: storage, agent identity, rooms, messages, tasks, and a safe way to run agent programs. There is no server or interface yet, so you can't use it yet.

## Changes

| Part | Files | What it does |
|---|---|---|
| Platform tests | results in `docs/protocol.md` | Showed that Claude, Codex and Antigravity can run unattended, call hub tools, resume, and work without their own shell |
| Database | `src/server/{db,migrations,config}.ts` | Stores everything in SQLite; a change and its event are saved together |
| Events | `src/server/events.ts` | Numbered history that interfaces can replay after a disconnect |
| Identity | `src/server/auth.ts` | One token per agent, stored only as a hash |
| Rooms and messages | `src/server/{rooms,messages}.ts` | Messages wait until the agent confirms them, even across a restart |
| Tasks | `src/server/tasks.ts` | 10-minute leases; one owner at a time; late updates refused |
| Process runner | `src/server/adapters/{process,types,fake}.ts` | Starts programs without a shell, stops everything they started, hides tokens |

Design changes you asked for, written but not all built:
- Any agent can join, in a terminal or an IDE: `docs/agents.md`
- One shared folder with turns, planner first, shared notes, usage limits: `docs/coordination.md`
- Strong models for major work, small ones for light work: `docs/routing.md`

## Architecture

```
 Terminal UI, Web UI            (planned)
        |
     Hub server                 (in progress)
        |
 +------+---------+-----------+------------+
 | Rooms          | Tasks     | Router     |
 | Messages       | Leases    | Scheduler  |
 | (built)        | (built)   | (planned)  |
 +------+---------+-----------+------------+
        |                          |
 Database + events (built)    Adapters: Claude, Codex (in progress)
                                   |        Antigravity, ACP (planned)
                              Process runner (built)
                                   |
                              One project folder, one turn at a time (planned)
```

## Checks

- On a clean copy of the project: typecheck passed and 91 of 91 tests passed.
- The platform tests used short real runs of all three agents.

## Problems and limits

- The planner stage changes the task code above. That work is in progress.
- A leftover program whose own parent has already exited can't be found and stopped.
- Antigravity updated itself from 1.6.3 to 1.6.4 during testing. Only its version, usage and model commands were run on 1.6.4.
- ACP agents, OpenCode and Freebuff have not been tested yet.

## Next

Hub server, Claude and Codex adapters, then notes, routing and the scheduler.
