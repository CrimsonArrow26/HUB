# 19. Crash recovery (Phase 8, tasks 1 and 2)

2026-12-26

## What it does

If the hub is killed, the next start puts everything right before any agent works again. No message is lost, no work is accepted twice and no command runs a second time by itself.

| Left by a crash | At the next start |
|---|---|
| A turn that was running | Marked as interrupted. Its messages are delivered again and the task goes on |
| A command that was running | Marked as interrupted and the agent is told. Never run again by the hub |
| An approval that was waiting | Closed as not run. The agent is told and can ask again |
| The project folder in use | Changes are kept, and the turn continues or ends as one commit |
| A commit made but not recorded | Found, not repeated |
| A note half written | Finished once |
| Agent programs still running | Stopped, before anything else starts |

The plan said a waiting approval stays open. It is closed instead: the agent that asked is gone, and approving a command hours later that nobody waits for would be a surprise.

## Changes

| File | Purpose |
|---|---|
| `src/server/recover.ts` | One hub per data folder; record of running programs; stopping leftovers |
| `src/server/migrations.ts` | Second migration: table `processes` |
| `src/server/adapters/process.ts`, `codex.ts`, `terminal.ts` | Report each program as it starts and ends |
| `src/server/main.ts` | Calls recovery first |
| `tests/recover.test.ts`, `tests/e2e/crash.test.ts`, `tests/fixtures/crash-hub.ts` | Tests |

The other rows of the table above were built with their own modules in earlier phases.

## How it fits

```
hub starts
  → lock the data folder (a second hub is refused)
  → stop leftover agent programs
  → end interrupted commands and approvals
  → finish notes, then the folder's last save
  → mark interrupted turns, start giving out work
```

**Finding leftovers.** Windows ends programs the hub started itself when the hub dies. It doesn't end what those started, such as the real agent behind a `.cmd` file. Such an agent could go on editing the project. So the hub also stops children of the programs it had on record.

Windows reuses process numbers. A program is stopped only if its start time matches the record, or if it was started by a recorded program while the hub was known to be alive.

## Checked

**Crash test:** a real hub process killed 20 times, at six different moments: just after starting, during a turn, with a task in hand, before a command, during a command and after submitting work. In the last run, 4 tasks took 62 turns and 7 commands. Every message arrived, every command ran at most once, and each task became exactly one commit.

**Leftovers:** an agent behind a `.cmd` file survived its hub and was stopped by the next start. A program that only shared the number was left alone.

**Full tests:** 762 of 763, then **763 of 763**. The failure was in the crash test, which mistook an unrelated program with a reused number for a leftover. Build passes.

**Found and fixed:** the first version looked only for the recorded program itself. The test passed even with the stopping switched off, which showed that it would never have found a real leftover.

## Limits

- An agent behind a `.cmd` file that starts less than about 0.3 seconds before the crash can be missed.
- A program that was started by a leftover, and whose own parent has already gone, is not found.
- A power cut was not tested, only killing the program.

## Next

A final run with real agents, and the README.
