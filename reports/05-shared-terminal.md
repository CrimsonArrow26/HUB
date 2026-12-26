# 05: Shared terminal

2026-12-26. Second half of Phase 3 task 2.

## Result

The hub can run commands, each in a real terminal of its own, so several agents' commands can run and be watched at once. Agents can't use it yet: approvals and the tools come next.

## Changes

| File | What it does |
|---|---|
| `src/server/terminal.ts` | Starts, shows, types into and stops commands |
| `src/server/migrations.ts` | New `run_output` table for what commands print |
| `tests/terminal.test.ts` and its fixture | 24 tests |

## Architecture

```
 command rules                 approvals (next)
   | run now                      | approved text and folder, once
   v                              v
 +------------------------------------------+
 | terminal.ts: one terminal per command    |
 +-----+----------------+-------------------+
       |                |
  node-pty        SQLite: runs, run_output (up to 5 MB each)
       |                |
  the program     run.created, run.output, run.updated events
                        |
                  terminal and web interfaces
```

- Hub tokens are taken out of the command's environment and hidden in its output.
- Stopping a command also stops the programs it started.
- Commands left over from a crash are marked `interrupted` and never run again by themselves.
- Approved text always runs in one fixed shell (`cmd`), which the approval screen must show.

## Checks

- The terminal's 24 tests passed once, and the build passes.
- Only 4 of 33 planned deliberate breaks were judged before testing moved to the shared list. All 4 were noticed.
- The full test suite was **not run** for this piece; it is on `docs/test-list.md`.

## Problems and limits

- It uses a few private parts of `node-pty`, so that package stays at exactly 1.1.0.
- A program that detaches into its own window after its parent has gone can survive a stop.
- `ANTHROPIC*` and `CLAUDE*` variables are removed from commands, so tests that need them won't find them.
- Each finished command leaves about 2 Windows handles open until the hub closes.

## Next

Approvals, and the tools that let agents run commands.
