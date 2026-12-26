# 12: Command approvals

2026-12-26. Phase 3 task 3, first part.

## Result

Agents can ask the hub to run a command. Safe ones run at once; everything else waits for you, and exactly the text you saw is what runs. Agents that ask before using their own tools go through the same rules. **It isn't connected to the agent tools, API or interfaces yet.**

## Changes

| File | What it does |
|---|---|
| `src/server/approvals.ts` | Requests, your decisions, waiting for the folder, running, telling the agent, cleaning up after a crash |
| `src/server/files.ts` | `mayUse`: whether a path is inside the project and not protected |
| `src/server/adapters/{types,acp}.ts` | A permission request now says its kind, such as `edit` or `read` |
| `src/shared/types.ts` | The approval type and the status `cancelled` |
| `src/server/migrations.ts` | Task and agent on runs and approvals (went in with the routing commit) |
| `tests/approvals.test.ts`, `tests/acp.test.ts` | Tests with real git, npm and node commands |

## Architecture

```
 agent: hub_run_command, or its own tool asking first
      |
 command rules ── safe ──────────────► runs now
      |
      └─ anything else ─► approval ─► you
                                      ├─ approve ─► agent still has the folder? ─► runs once
                                      │                 └─ no ─► waits for its turn
                                      └─ deny ────► never runs; the agent gets your reason
```

| Situation | What happens |
|---|---|
| No folder turn | Only read-only git runs; the rest is refused at once |
| Task blocked, cancelled or moved to another agent | The request is cancelled and the agent told |
| Waiting command, or one running in the foreground | Keeps the turn; foreground runs for up to 1 hour |
| Background command, such as a dev server | Goes on after the turn |
| Hub stops | Waiting and running commands end as `interrupted` and never run again |

For agents using their own tools, edits to normal project files are allowed during their turn, and reading project files at any time. Protected files, the hub's notes and anything outside the project still ask you, or are refused without the turn.

## Checks

- The build passes.
- Approval tests: 18 of 19 passed at first; the plain output kept an erased progress character. 19 of 19 after the fix.
- After adding the edit rules, 2 of 34 approval and ACP tests failed: one old expectation, and one mistake in recognising hub tool names. 34 of 34 after fixing them.
- File tool tests passed. The full test suite was **not run**.

## Problems and limits

- An agent's own tools describe themselves. The hub checks the description, so an agent program that lies about what it does isn't caught here; the agent check and its label cover that.
- An approved command from an agent's own shell runs without the hub's git protections. The approval says which shell is used.
- "Always allow" is one list for both shells.
- Commands with invisible characters are refused, which also refuses some emoji.

## Next

The scheduler, then connecting everything.
