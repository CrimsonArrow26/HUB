# 03: Claude and Codex connections

2026-12-26. Phase 2, tasks 3 and 4.

## Result

The hub has the code to run Claude Code and Codex for one turn at a time, continue their earlier session, choose a model and effort, and read their usage limits. Nothing calls it yet: the scheduler comes next.

## Changes

| File | What it does |
|---|---|
| `src/server/adapters/claude.ts` | Runs Claude Code and reads its output |
| `src/server/adapters/codex.ts` | Finds the Codex app's own `codex.exe`, runs it and reads its output |
| `tests/claude.test.ts`, `tests/codex.test.ts` | 24 and 33 tests, using recorded and handwritten output |
| `tests/fixtures/claude/`, `tests/fixtures/codex/` | That output, with a note on where each file came from |
| `docs/protocol.md`, `docs/coordination.md` | Corrected commands and usage sources |

## Architecture

```
 scheduler (next)
     |  runTurn(prompt, access, model, effort)
     v
 +-------------+   +-------------+
 | claude.ts   |   | codex.ts    |     same interface
 +------+------+   +------+------+
        |                 |
        +---- process.ts -+            no shell, time limit,
              |                        whole process tree stopped
              v
        claude / codex  ---- hub tools ---->  /mcp
              |
              v
   text, tool, error and usage events, then one result:
   ok | signed_out | quota | session_lost | other
```

- **Access:** an agent without the turn gets no way to edit files. Neither product gets its own shell.
- **Token:** it is passed only in the program's environment, never in a file or argument.
- **Lost session:** a new one is started once, and the owner sees a message about it.
- **Limits:** read during turns, and between turns without using a model.

## Checks

- Build passed and 185 of 185 tests passed, on a clean copy of the project.
- The real Claude Code ran against a fake model server: first turn, resume, reading, unknown session, bad model and hub failure.
- The real Codex reported its version and current limits.
- Claude: 24 deliberate breaks. 23 were caught; a test was added for the other. Codex: all 18 were caught.
- The fixtures were searched for names, email addresses, account ids and keys. None were found.

## Problems and limits

- **Codex can edit `.hub/`.** Claude is blocked from it, but Codex has no matching setting. The hub must check the folder when a turn ends.
- Used-up limits, expired sign-in and lost Codex sessions are recognised from documentation, source code or faked replies, not from the real services.
- Changing the model when Codex resumes is documented but untested.
- Claude may send its first request before a failed start is stopped, which costs a little usage.
- The Codex weekly limit was at 91%, so its live check will be short or postponed.

## Next

Shared notes and usage limits, then the router and scheduler, then a live check.
