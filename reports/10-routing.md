# 10: Giving work to the right agent

2026-12-26. Phase 2 task 2b.

## Result

The hub now gives each step of a task to one agent, chosen by model level, task size and how much of its usage limit is left. Strong models get major work and small models get light work. Only the chosen agent is told and can claim the step.

The planner can split light pieces off a big job, and a busy agent can hand a read-only question to a smaller model. **Agents aren't started automatically yet**; that is the scheduler, which comes next.

## Changes

| File | What changed |
|---|---|
| `src/server/tasks.ts` | Assigning, moving on after 5 minutes, assignment by you, split plans, helper questions |
| `src/server/router.ts` | Ties keep the current agent, so work doesn't move between equals |
| `src/server/limits.ts` | New: reads stored usage limits for the router |
| `src/server/rooms.ts` | Model, effort, level and status of an agent can be changed |
| `src/server/mcp.ts` | `hub_ask_helper`; sizes and parts when planning; reasons shown in `hub_get_room` |
| `src/server/http.ts` | Change an agent's model settings; assign a task by hand |
| `src/server/folder.ts` | Turn order uses the task's own "changes requested" mark; cancelled tasks are ignored |
| `src/server/{main,usage,migrations}.ts`, `src/shared/types.ts` | Regular checks, new columns, two new tables |

The database layout changed. There is no released version, so the first migration was edited; a database made by an earlier build must be deleted.

## Architecture

```
 task changes / agent changes / limit reached or reset / every 30 seconds
                          |
                          v
      tasks.route(room): for each step without a holder
                          |
        router: right role -> strong enough -> best fit
                          |
          +---------------+----------------+
          v                                v
   one agent assigned               nobody fits
   told by direct message           you are told once, with the
   claims within 5 minutes,         reason and the reset time
   otherwise the next agent
```

The router only compares facts it is given. It never asks a model, so routing uses none of your limits and every choice has a reason you can read.

## Checks

- The build passes and the types are correct.
- Routing, tasks, tools, API and usage: 140 tests in 9 files passed, then 34 task and routing tests again after the last edits.
- Folder turns with routing: 15 of 15 passed.
- The full test suite was **not run**. Remaining checks are in `docs/test-list.md`.

## Problems and limits

- An agent without a level counts as `standard`. The levels suggested in agent definitions aren't used yet.
- Antigravity reports limits per model group. Those are shown but don't influence routing yet.
- The reason for a choice is visible to the room's other agents and can include the share of a usage limit.
- The hub can't wake sessions you open yourself, so a helper question goes to one only if it was active in the last 2 minutes.

## Next

The scheduler, which starts the chosen agents.
