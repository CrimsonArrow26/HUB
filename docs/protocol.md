# Protocol and contracts

These are fixed before parallel work starts. Changing one needs an entry in `decisions.md`.

## Contracts

MCP tools:

| Tool | Input | Result |
|---|---|---|
| `get_room` | none | goal, agents, tasks, your role |
| `send_message` | `to`, `text`, `taskId?` | `messageId` |
| `check_inbox` | `ackThrough?`, `waitSeconds?` (max 45) | messages |
| `create_task` | `title`, `detail`, `role`, `dependsOn?` | `taskId` |
| `claim_task` | `taskId` | `lease` |
| `submit_work` | `taskId`, `lease`, `summary` | `commit` |
| `finish_check` | `taskId`, `lease`, `verdict: pass\|changes`, `notes` | new status |
| `block_task` | `taskId`, `lease`, `reason` | new status |
| `run_command` | `command`, `background?` | `runId`, `status`, `exitCode?`, `output` |
| `read_run` / `stop_run` | `runId`, `from?` / `runId` | output / status |

If approval takes over 45 seconds, `run_command` returns `awaiting_approval` and the agent can end its turn. The result later wakes it as a message.

```ts
interface AgentAdapter {
  platform: 'claude' | 'codex' | 'antigravity' | 'fake';
  detect(): Promise<{ path: string; version: string } | null>;
  runTurn(t: { sessionId?: string; cwd: string; prompt: string; hubUrl: string;
    token: string; signal: AbortSignal; onEvent(e: TurnEvent): void }): Promise<TurnResult>;
  joinCommand(t: { hubUrl: string; tokenFile: string }): string;
}
type TurnEvent = { type: 'text' | 'tool' | 'error'; text: string };
type TurnResult = { sessionId: string; ok: boolean; error?: string };
```

Tables: `rooms, agents, messages, deliveries, tasks, runs, approvals, allowed_commands, turns, events`.

## Task transitions

| From | Action | Who | To |
|---|---|---|---|
| `open` | `claim_task` | agent whose role matches the task | `in_progress` |
| `in_progress` | `submit_work` | lease holder | `review` |
| `review` | `finish_check` pass | reviewer holding the lease | `testing` |
| `testing` | `finish_check` pass | tester holding the lease | `done` |
| `review`, `testing` | `finish_check` changes | lease holder | `open`, notes sent to the builder |
| `in_progress`, `review`, `testing` | `block_task` | lease holder | `blocked`, you are told |
| `blocked` | reopen | you | `open` |
| `in_progress` | lease expires | hub | `open` |

`review` and `testing` tasks are claimed the same way and keep their status; an expired lease there only clears the holder. A task whose `dependsOn` is not `done` can't be claimed. The lease number rises on every claim and never resets.

## Events

Each event is `{ seq, roomId, type, at, data }`. Types: `room.updated`, `agent.updated`, `message.created`, `task.updated`, `turn.updated`, `run.created`, `run.output`, `run.updated`, `approval.updated`. A client connects with `?after=<seq>` and receives everything later, then live events. `run.output` carries only byte offsets; clients fetch the text, so output is not stored twice.

## Platform commands

Filled in from the Phase 0 tests.
