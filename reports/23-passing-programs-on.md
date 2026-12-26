# 23. Programs that keep running pass to another agent

2026-12-26

## What changed for you

An agent can start a program that keeps running, such as a dev server, with `hub_run_command` and `background`. It now stays useful when that agent can't go on:

| When | Before | Now |
|---|---|---|
| Its agent is stopped, paused or fails, or its time runs out | The program was ended | Another agent that can work takes it over |
| Another agent gets the project folder | It went on, but only the first agent could stop it | The agent with the folder takes it over and can stop or restart it |
| No other agent can work | The program was ended | The same |

Everyone in the room gets one message about it. That message wakes nobody, so it costs no extra turn. The new agent hears how the program ends.

## What still ends

- **Commands in the foreground.** They belong to the work that was stopped.
- **Programs an agent started outside the hub's terminal.** The hub never showed you those, has no output from them, and can't tell a server from a program that changes files. Passing them on would let them get around your approval. Agents are told to use `background` instead.

## How it works

```
 background command ─┬─ its agent can't go on ─► who has the folder, else who has fewest commands
                     │                            └─ nobody ─► ended
                     └─ another agent gets the folder ─► that agent
```

"Can work" means idle or working, not at a usage limit, and with fewer than 5 commands running. The program itself isn't touched; only its owner in the database changes.

| Part | Files |
|---|---|
| Passing on | `src/server/approvals.ts` |
| What agents read | `src/server/mcp.ts` |
| Test | `tests/approvals.test.ts` |

`hub` was also set up on this PC with `npm link`, after the owner agreed. It works in every folder.

## Checked

- Full test run: 793 of 793, and the build.
- `hub status` from another folder.

## Not proven

- Not tried with real agents yet.
- A program that goes on can change files between turns. The hub then pauses the room, as it already did.
