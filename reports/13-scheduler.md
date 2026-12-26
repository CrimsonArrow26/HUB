# 13: Scheduler

2026-12-26. Phase 2 task 2.

## Result

The hub now starts agents by itself when there is work for them, one turn at a time, and stops or pauses them when something goes wrong. **It isn't connected to the running hub yet**, so it has only worked with stand-in agents.

## Changes

| File | What it does |
|---|---|
| `src/server/scheduler.ts` | Decides who starts and why, runs the turn, records it, handles failures and limits |
| `src/server/prompt.ts` | Writes what an agent reads at the start of a turn |
| `src/server/tasks.ts` | Time to claim can be restarted for single tasks |
| `src/server/folder.ts` | `isOpen`, so no agent starts before you start the room |
| `tests/scheduler.test.ts` | 13 tests |

## Architecture

```
 message, task, folder or room changes
      |
 look at every free agent in the room
      |
      ├─ holds a task, or one is offered to it ─► claim it for the agent
      ├─ has a direct message
      └─ otherwise nothing
      |
 building or testing? ─► needs the project folder ─► wait in the queue
      |
 model turn ─► good: messages count as read
            ├► failed: messages stay, tried again after a pause, 3 in a row end it
            ├► signed out or out of quota: pause with the reason
            └► handed on the folder: 15 seconds to finish, then stopped
```

| Rule | Why |
|---|---|
| The hub claims the task before the turn | The agent starts with the right access, and can't forget to claim |
| The next agent gets the folder only after the last one's turn has ended | Their changes don't mix |
| An agent that stops without handing on its work gets one reminder | Saves turns; after that the lease runs out and another agent takes over |
| Waiting for the folder doesn't use up the time to claim | A long build isn't the next agent's fault |
| Agents with their own permissions only run while they have the folder | They can't be stopped from editing |
| Each message stands between marks with a random code | Text from an agent can't pretend to come from you |

## Checks

- The build passes.
- Scheduler tests: 12 of 13 passed at first; the test had skipped the clean-up that runs every 30 seconds. 13 of 13 after correcting it, together with the task and routing tests: 47 of 47.
- The full test suite was **not run**.

## Problems and limits

- An agent could still change a file in the seconds after handing on its work. That change would be saved as the next agent's.
- An agent with its own permissions can't answer a message unless it has a task or the message is about one. You are told when that happens.
- If the hub crashes, agent programs it started may go on running. Phase 8 deals with that.

## Next

Connect everything in the running hub, then run all collected tests.
