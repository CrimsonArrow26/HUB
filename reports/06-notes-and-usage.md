# 06: Shared notes and usage limits

2026-12-26. Phase 2 tasks 2c and 2d.

## Result

- Agents share `plan.md`, `decisions.md`, `risks.md`, `questions.md`, `findings.md` and `progress.md` in the project's `.hub` folder. Every entry carries the agent's name, roles and time.
- The hub stores the usage limits each product reports, warns you at 90%, and stops giving work to an agent whose limit is used up until it resets.

The figures start to arrive once the scheduler runs agents, and you will see them in the interfaces.

## Changes

| File | What it does |
|---|---|
| `src/server/notes.ts` | Saves notes and adds them to the files |
| `src/server/usage.ts` | Limits per product; context size and cost per agent |
| `src/server/mcp.ts` | New tool `hub_add_note`; agents see their own limits |
| `src/server/http.ts` | Notes and usage for the interfaces |
| `src/server/tasks.ts` | Finished steps go into `progress.md`; a limited agent's task is freed |
| `src/server/rooms.ts` | A new goal restarts the turn count |
| `src/server/migrations.ts` | Tables for notes and usage, and the ones folder turns will use |

## Architecture

```
 agent -- hub_add_note --+          product -- usage figures --+
 finished stage ---------+                                     |
                         v                                     v
                  database first                       one figure per account
                         |                                     |
                         v                      90%: you are told
        .hub/decisions.md, risks.md ...         100%: its agents wait for the
        (added at the end, never replaced)      reset and their tasks are freed
```

- The hub only adds to the end of a file, so your own edits stay. The next entry mentions an outside change.
- If a file can't be written, work continues, you are told once, and the hub tries again.
- After a crash, each entry's id shows whether it was already written.
- An agent's text can't look like another agent's entry.

## Checks

- The build passes.
- 106 of 107 related tests passed. The failure was a wrong time in one new test. After the fix, only that file was run again: 8 of 8 passed.
- The full test suite was **not run**; it is on `docs/test-list.md`.

## Problems and limits

- If you save an older copy of a notes file, entries added since then disappear from the file. The database keeps them.
- A limit for a single model warns you but doesn't stop the account's other agents.
- A used-up limit without a reset time is tried again after an hour.
- Sessions you open yourself keep their task at a limit, because the hub can't see what they are doing.

## Next

Connect the routing rules to tasks, then the scheduler.
