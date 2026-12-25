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
| `list_files` | `path?` | files in your worktree, without git-ignored ones |
| `read_file` | `path`, `fromLine?`, `lines?` | text |
| `search_files` | `text`, `path?` | matching lines |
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

### Codex 0.167.0-alpha.3.2

First turn: `codex.exe exec <flags> -`. Resume: `codex.exe exec resume <flags> <thread_id> -`. Put the token in the `HUB_TOKEN` environment variable. Pass each `key="value"` as one argument; the quotes are part of the TOML value.

```
--json --strict-config --skip-git-repo-check --ignore-user-config --ignore-rules
-c approval_policy="never"
-c sandbox_mode="workspace-write"
-c windows.sandbox="unelevated"
-c sandbox_workspace_write.exclude_tmpdir_env_var=true
-c sandbox_workspace_write.exclude_slash_tmp=true
-c sandbox_workspace_write.network_access=false
--disable shell_tool --disable apps --disable plugins --disable hooks --disable memories --disable goals
--disable image_generation --disable computer_use --disable browser_use --disable in_app_browser
-c agents.enabled=false
-c skills.include_instructions=false
-c web_search="disabled"
-c mcp_servers.hub.url="<hub>/mcp"
-c mcp_servers.hub.bearer_token_env_var="HUB_TOKEN"
-c mcp_servers.hub.required=true
-c mcp_servers.hub.enabled_tools=["<tool>", ...]
-c mcp_servers.hub.tools.<tool>.approval_mode="approve"
```

- Pass every flag again on resume; otherwise the sandbox falls back to read-only.
- Without `approval_mode="approve"`, hub calls are cancelled. Without `required=true`, a turn with the hub down still reports success.
- Without `windows.sandbox`, every edit is rejected.
- With its shell removed, Codex can edit files but **can't read or list them**. The hub supplies `list_files`, `read_file` and `search_files`.
- `~/.codex/AGENTS.md` still loads; no flag was found to stop it.
- Session id: `thread.started.thread_id`. Text: `item.completed` with `item.type` `agent_message`; the last is the final answer. Hub calls: `mcp_tool_call`. Edits: `file_change`.
- Success: `turn.completed` and exit code 0. Failure: `turn.failed.error.message`. Startup failures print only to stderr.
- Rejected edits appear only on stderr, as `patch rejected:`. Show them in the turn's events.

### Antigravity

Test running.
