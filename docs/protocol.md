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

Proven in Phase 0. Spawn the program directly, without a shell, in the agent's worktree. Send the prompt on stdin.

### Claude Code 2.1.358

```
claude -p --output-format stream-json --verbose --restricted
  --tools Read,Edit,Write,Glob,Grep
  --permission-mode acceptEdits --permission-prompts none
  --mcp-config <file> --strict-mcp-config --allowedTools mcp__hub__<tool> ...
  [--resume <session_id>]
```

- Pass every flag again on resume.
- Both `--restricted` and `--tools` are needed. `--restricted` keeps out user and project hooks, plugins and settings, and limits file tools to the worktree. `--tools` removes the shell and subagent tools.
- List each hub tool in `--allowedTools`; unlisted ones are denied.
- Remove inherited `CLAUDE*` and `ANTHROPIC*` variables from the environment. Sign-in still works.
- `init` event: `session_id`, `tools[]`, `mcp_servers[].status`. Stop the turn if `hub` isn't `connected`, or if `tools[]` contains anything not requested.
- Text and tool calls: `assistant` events, `message.content[]` items of type `text` and `tool_use`.
- Success means the `result` event has `is_error: false` **and** the exit code is 0. `subtype` can say `success` on an API error.
- An unknown resume id gives only a `result` with `startup_failure_reason: "resume_target_not_found"`. Start a new session.
- Ignore unknown event types.
- Unproven: whether a project's `CLAUDE.md` loads under `--restricted`. Check in the Phase 2 live test.

### Codex

Test running.

### Antigravity

Test running.
