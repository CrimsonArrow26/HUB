# 08: Folder turns and commits

2026-12-26. Phase 3 task 1.

## Result

The hub can lend the project folder to one agent at a time, commit each agent's work under its own name, and merge when you say so. **Nothing uses it yet:** the scheduler and tools will be connected to it next.

## Changes

| File | What it does |
|---|---|
| `src/server/folder.ts` | Turns, the queue, saving work, merging, recovery after a crash |
| `src/server/git.ts` | Runs Git without starting programs a project names in its settings |
| `tests/folder.test.ts` | 15 tests with real Git repositories |

No packages were added.

## Architecture

```
 agent asks --> queue --> turn starts --> agent edits --> turn ends
                            |                               |
              nothing changed since the last turn?          v
                 yes: go on   no: room pauses,        one commit, agent as author
                              you decide              on the branch hub/<room>
                                                            |
                                              only you can merge into your branch
```

- The database decides who has the turn. `.hub/turn.json` is a copy for agents to read.
- Each save is written to the database before a branch moves, so a crash can't lose or repeat a commit.
- When an agent's time runs out, the hub stops it, then saves its changes as "Unfinished work by <agent>".

## Behaviour to know about

- **Git settings and hooks changed during a turn are put back**, because they can start programs. This also undoes useful changes, such as adding a remote. The changed files are kept in the hub's data folder and you are told.
- An agent's own commits are replaced by one hub commit with the same files.
- `.env*` (including `.env.example`), key files, `.npmrc` and files containing a hub token are never committed.
- A merge moves your branch but leaves the folder on `hub/<room>` until the room is closed.
- During a turn, a copy of `.git/config` is in the hub's data folder. If a remote's address holds a token, so does the copy.

## Checks

- The build passes.
- In the first run, 10 of 15 tests passed. Three failures were wrong expectations and two were the 5-second limit; only the test file was changed. Second run: 15 of 15.
- The full test suite was **not run**.

## Problems and limits

- An agent's changes to `.hub/*.md` are reported, not undone, because the hub can't tell them from yours.
- Large repositories, Git LFS, submodules and linked worktrees are untested.

## Next

Connect turns to the scheduler, `hub_submit_work` and command approvals.
