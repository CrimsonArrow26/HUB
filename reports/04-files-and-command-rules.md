# 04: File tools and command rules

2026-12-26. Phase 2 task 2b and the first half of Phase 3 task 2.

## Result

The hub can list, read and search project files for agents that have no shell, such as Codex. It can also decide which commands run at once and which wait for your approval. Neither is connected to the agents' tools yet.

## Changes

| File | What it does |
|---|---|
| `src/server/files.ts` | Lists, reads and searches files inside the project folder only |
| `src/server/policy.ts` | Sorts commands into "run now" and "ask first", and starts git without the project's own programs |
| `tests/files.test.ts`, `tests/policy.test.ts` | 370 tests |

## Architecture

```
 agent ---- hub_read_file ----> files.ts ----> project folder
   |                              refuses: outside paths, links that lead out,
   |                              .git, .env*, agent connection files
   |
   +------ hub_run_command ---> policy.ts
                                  |-- on the safe list -----> run now
                                  |-- always allowed here --> run now
                                  +-- anything else --------> ask you
```

**Runs without asking**
- `npm test` and `npm run test`, `build`, `lint` or `typecheck`, exactly as written
- `git status` with no options
- `git diff` and `git log` with a short list of read-only options, and no paths or versions

**For the code that starts commands**
- Git commands must go through `disableProjectFilters` and `gitEnv` first. A project's git settings can otherwise start a program during `git status`.
- An always-allowed command has no prepared program path, so it runs the same way as an approved one.

## Checks

- Build passed and 572 of 572 tests passed, on a clean copy of the project.
- Attack tests first show that plain git starts a planted program, then that the hub's version doesn't.
- About 75 deliberate breaks. Seven were missed at first; the tests were tightened and all but one are now caught. The last overlaps with another protection.
- With 20,000 files: listing took 0.25 s and a full search 3.8 s.

## Problems and limits

- `npm test` runs code the agents wrote. The rules are not a sandbox.
- A hard link to `.env` under another name can't be detected.
- Git filters are checked just before git starts; a change in that instant would be missed.
- `git status --short` and `git diff <file>` ask, because only listed forms are allowed.

## Next

Connect both to the agents' tools, with approvals and the shared terminal.
