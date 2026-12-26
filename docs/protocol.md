# Protocol and contracts

These are fixed before parallel work starts. Changing one needs an entry in `decisions.md`.

## Contracts

MCP tools. The `hub_` prefix keeps them apart from built-in tools: Codex and Antigravity both have their own `send_message`.

| Tool | Input | Result |
|---|---|---|
| `hub_get_room` | none | goal, agents, tasks, your role and your own usage limits |
| `hub_send_message` | `to`, `text`, `taskId?` | `messageId` |
| `hub_check_inbox` | `ackThrough?`, `waitSeconds?` (max 45) | messages |
| `hub_create_task` | `title`, `detail`, `size?: light\|standard\|major`, `dependsOn?` | `taskId` |
| `hub_claim_task` | `taskId` | `lease`, detail, plan, latest notes |
| `hub_submit_plan` | `taskId`, `lease`, `plan`, `size`, `parts?: { title, plan, size, when: before\|after }[]` | new status, ids of the parts |
| `hub_ask_helper` | `question`, `taskId?` | who was asked, or that nobody is free |
| `hub_return_to_planner` | `taskId`, `lease`, `reason` | new status |
| `hub_submit_work` | `taskId`, `lease`, `summary` | `commit` |
| `hub_finish_check` | `taskId`, `lease`, `verdict: pass\|changes`, `notes` | new status |
| `hub_block_task` | `taskId`, `lease`, `reason` | new status |
| `hub_propose_hook` | `taskId`, `lease`, `path`, `content` | the path; the change waits for you |
| `hub_add_note` | `file: decisions\|risks\|questions\|findings`, `title`, `text`, `taskId?` | the entry as written, and a warning if it isn't in the file yet |
| `hub_read_diff` | `taskId` | the task's committed changes |
| `hub_list_files` | `path?` | files in the project, without git-ignored ones |
| `hub_read_file` | `path`, `fromLine?`, `lines?` | text |
| `hub_search_files` | `text`, `path?` | matching lines |
| `hub_run_command` | `command`, `background?` | `runId`, `status`, `exitCode?`, `output` |
| `hub_read_run` / `hub_stop_run` | `runId`, `from?` / `runId` | output / status |

If approval takes over 45 seconds, `hub_run_command` returns `awaiting_approval` and the agent can end its turn. The result later wakes it as a message. An approval is `pending`, `approved`, `denied` or `cancelled`. An agent can have 5 commands waiting and 5 running. If the hub stops, both end as `interrupted` and are never run again.

```ts
interface AgentAdapter {
  detect(): Promise<{ path: string; version: string } | null>;
  runTurn(t: { agentId: string; sessionId?: string; cwd: string;
    /** 'read' unless the agent holds the turn. */
    access: 'read' | 'write'; model?: string; effort?: string; prompt: string; hubUrl: string;
    token: string; signal: AbortSignal; onEvent(e: TurnEvent): void;
    onPermission(p: PermissionRequest): Promise<'allow_once' | 'reject'> }): Promise<TurnResult>;
  /** Ends anything kept running between turns for this agent. */
  release(agentId: string): Promise<void>;
  /** Account limits, for products that can be asked without a model turn. */
  usage?(): Promise<Usage | null>;
}
type TurnEvent =
  | { type: 'text' | 'tool' | 'error'; text: string }
  | { type: 'usage'; usage: Usage };
type Usage = {
  limits: { label: string; usedPercent: number; resetsAt: number | null }[];
  contextUsed?: number; contextSize?: number; cost?: string };
type PermissionRequest = { title: string; command?: string; paths?: string[] };
type TurnResult =
  | { ok: true; sessionId?: string }
  | { ok: false; sessionId?: string; error: string;
      kind: 'signed_out' | 'quota' | 'session_lost' | 'other' };
```

Adapters are chosen by an agent definition's `connect` value; see [agents.md](agents.md). A platform is an open text id, not a fixed list. Join instructions come from the definition, not the adapter.

Tables: `rooms, agents, messages, deliveries, tasks, runs, run_output, approvals, allowed_commands, turns, folders, folder_turns, notes, note_files, usage, agent_usage, owner_notices, helper_questions, agent_checks, agent_confirmations, hook_changes, events`.

## Task transitions

| From | Action | Who | To |
|---|---|---|---|
| `open` | `hub_claim_task` | planner | `planning` |
| `planning` | `hub_submit_plan` | lease holder | `ready` |
| `ready` | `hub_claim_task` | builder | `in_progress` |
| `in_progress` | `hub_submit_work` | lease holder | `review` |
| `review` | `hub_finish_check` pass | reviewer holding the lease | `testing` |
| `testing` | `hub_finish_check` pass | tester holding the lease | `done` |
| `review`, `testing` | `hub_finish_check` changes | lease holder | `ready`, notes sent to the builder |
| `in_progress`, `review`, `testing` | `hub_return_to_planner` | lease holder | `open`, reason sent to the planner |
| `planning`, `in_progress`, `review`, `testing` | `hub_block_task` | lease holder | `blocked`, you are told |
| `blocked` | reopen | you | `ready` if it has a plan, otherwise `open` |
| `planning`, `in_progress` | lease expires | hub | `open`, `ready` |
| `ready`, a part nobody started | new plan for the whole task | hub | `cancelled` |

`review` and `testing` tasks are claimed the same way and keep their status; an expired lease there only clears the holder. The lease number rises on every claim and never resets.

- Agents have one or more roles: planner, builder, reviewer, tester. The builder of a task never reviews or tests it.
- A task can be planned at any time, but can't be built until everything in `dependsOn` is `done`.
- An agent holds one task at a time.
- The hub assigns each stage to one agent, and only that agent can claim it; see [routing.md](routing.md).
- Parts of a split plan start at `ready`. `before` parts must be done before the main task is built; `after` parts wait for it. A plan has up to 6 parts, each with a plan of up to 4 KB.
- Building and testing also need the folder turn; see [coordination.md](coordination.md).
- An expired lease frees the task at once: another agent can claim it before the hub's clean-up runs.
- An agent the hub starts can't claim a task while its account is at a usage limit, and the task it holds is freed.
- Changing the goal restarts the turn and no-progress counts.
- A paused room refuses new claims. Work already claimed can be finished.
- The hub sends a direct message, which wakes the agent, only to the agent a stage is assigned to. An agent holding another task is told when it is free. The message includes the notes when changes were requested or the plan came back.
- Dependencies are set when a task is created and must already exist in the same room. The only later change is adding the new parts of a split plan, so a cycle is impossible.
- Limits: messages 32 KB; task detail, plan, summary, notes and reasons 16 KB each, in UTF-8; titles one line of 200 characters.

## Errors

A refused request has a code and a message its sender can act on. Anything else is a bug in the hub.

| Code | Meaning |
|---|---|
| `not_found` | No such room, agent or task in your room |
| `forbidden` | Your role or room doesn't allow it |
| `conflict` | Not possible in the current state, such as an already claimed task or a paused room |
| `invalid` | The input itself is wrong |
| `stale_lease` | You don't hold the task with that lease, or the lease ran out |

## Events

Each event is `{ seq, roomId, type, at, data }`. Types: `room.updated`, `agent.updated`, `message.created`, `task.updated`, `turn.updated`, `turn.output`, `folder_turn.updated`, `note.added`, `usage.updated`, `run.created`, `run.output`, `run.updated`, `approval.updated`, `hook_change.updated`. A client connects with `?after=<seq>` and receives everything later, then live events. `room`, `agent`, `task` and `message` events carry the whole record after the change, as `data.room` and so on. `note.added` carries `data.note`; `usage.updated` carries `data.usage`, the room's whole list. `folder_turn.updated` carries `data.isOpen` (agents have started), `data.holder` (the turn or null), `data.waiting` and, when a turn ended, `data.ended` with `turn`, `commit` and `leftOut`. `agent.updated` is also sent when an agent reaches or leaves a usage limit. Renewing a lease, acknowledging messages and counting messages without progress write no event of their own. `run.output` carries only byte offsets; clients fetch the text, so output is not stored twice.

## HTTP and WebSocket

- Agent tokens work only on `POST /mcp`. The interface token works only on `/api` and `/ws`.
- `GET /api/rooms/:id` returns the room, agents, tasks, last 100 messages, `usage` and `seq`. In `usage`, `limits: null` means not reported. Connect to `/ws?room=<id>&after=<seq>` for everything later, one event per frame.
- `POST /api/agents/:id` takes `{ model?, effort?, level? }`; null leaves the model or effort to the product, and the model `auto` lets the hub pick one for each turn. `POST /api/tasks/:id/assign` takes `{ agentId }`.
- A room's `folder` says whether it was started, who has it and who waits. `approvals` are the commands waiting for you, `runs` the latest commands, `allowed` those you always allow.
- `POST /api/rooms/:id/start`, `/close`, `/keep`, `/merge` (`{ evenIfUnfinished? }`) and `/forget-command` (`{ command }`). No agent starts before `/start`, or a message with `ask`.
- `POST /api/rooms/:id/messages` (`{ to, text, taskId?, ask? }`) sends as the owner. With `ask`, it starts the room if needed, and one agent (`one`) or every agent (`all`) must answer a message to `all`. Returns `message`, `answering` (names) and `started` if it did. If the folder can't be opened, nothing is sent.
- `POST /api/agents/:id/pause` (`{ reason? }`), `/stop`, `/resume` and `/remove`. A removed agent stays in `agents` with `isRemoved`, to put a name to what it did; its name can be used again.
- `POST /api/approvals/:id` takes `{ decision: 'approve' | 'deny', always?, reason? }`.
- `hookChanges` in a room are changes to files that can start programs which wait for you (`pending`) or for the folder (`keeping`). `POST /api/hook-changes/:id` takes `{ decision: 'keep' | 'discard', reason? }`; a reason is sent to the agent.
- `GET /api/runs/:id/output?from=` returns raw terminal output. `POST /api/runs/:id/input` (`{ text }`), `/size` (`{ cols, rows }`) and `/stop`.
- `GET /api/tasks/:id/diff`.
- `GET /api/products` lists the kinds of agents with their label. `POST /api/products/:id/check` (`{ model? }`) starts a check that takes minutes; the list shows its result. `/confirm` takes `{ seen }`.
- `POST /api/rooms/:id/agents` returns a `token` only for joined agents.
- `GET /api/rooms/:id/notes/:file` returns `{ notes, problem }`, with `file` as in `decisions`. Your hand edits are only in the file itself.
- A browser can't set headers on a WebSocket, so it offers two subprotocols: `agent-hub` and `agent-hub.token.<token>`. The hub answers only `agent-hub`. Other clients use `Authorization: Bearer`. A token in the URL is refused.
- A client over 10 seconds behind is closed with 1013 and can reconnect with its last `seq`. Closing the hub sends 1001.
- Errors are `{ error, message }`: 400 invalid, 401 no valid token, 403 forbidden, 404 not found, 409 conflict or stale lease, 413 too large, 415 not JSON, 500 internal.
- MCP tool errors read `code: message`.

## Platform commands

Proven in Phase 0; lines marked otherwise are not. Spawn the program directly, without a shell, in the project folder. Send the prompt on stdin. Pass the model and effort on every turn: neither product reliably keeps them on resume.

### Claude Code 2.1.358

```
claude -p --output-format stream-json --verbose --restricted
  --tools Read,Edit,Write,Glob,Grep
  --permission-mode acceptEdits --permission-prompts none
  --mcp-config <json> --strict-mcp-config --allowedTools mcp__hub__<tool> ...
  --disallowedTools "Edit(/.hub/**)"
  [--model <name>] [--effort low|medium|high|xhigh|max] [--resume <session_id>]
```

- Pass every flag again on resume.
- `--mcp-config` holds JSON with the header `Bearer ${HUB_TOKEN}`, written exactly so. Claude Code fills it in from its environment, so the token is in no file or argument.
- Without the turn, `--tools` is `Read,Glob,Grep` and `--disallowedTools` is left out.
- `Edit(/.hub/**)` also covers Write, and held against other letter case, `..`, short names and UNC paths. It covers only the project's top-level `.hub`.
- Set `CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK=1` and `CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK=1`, so an unavailable model fails instead of being replaced, and `CLAUDE_CODE_DISABLE_ARTIFACT=1`, so no built-in server is added. The second had no visible effect in tests.
- Claude Code ignores an unknown `--effort`, so the adapter refuses it.
- Both `--restricted` and `--tools` are needed. `--restricted` keeps out user and project hooks, plugins and settings, and limits file tools to the project folder. `--tools` removes the shell and subagent tools.
- List each hub tool in `--allowedTools`; unlisted ones are denied.
- Remove inherited `CLAUDE*` and `ANTHROPIC*` variables from the environment. Sign-in still works.
- `init` event: `session_id`, `tools[]`, `mcp_servers[].status`. Stop the turn if `hub` isn't `connected`, or if `tools[]` contains anything not requested. `EndConversation` is allowed: `--tools` can't remove it, and it can only end the session. A first model request may already be on its way when the turn is stopped.
- Text and tool calls: `assistant` events, `message.content[]` items of type `text` and `tool_use`.
- Success means the `result` event has `is_error: false` **and** the exit code is 0. `subtype` can say `success` on an API error.
- An unknown resume id gives only a `result` with `startup_failure_reason: "resume_target_not_found"`. Start a new session.
- Ignore unknown event types.
- Limits: `rate_limit_event` during a turn. Between turns, the built-in `/usage` command answers without a model request; its report from a real subscription is untested.
- In an offline test no project `CLAUDE.md` text reached the model. Until the Phase 2 live test settles it, the prompt tells the agent to read the project's rules.

### Codex 0.167.0-alpha.3.2

First turn: `codex.exe exec <flags> -`. Resume: `codex.exe exec resume <flags> <thread_id> -`. Put the token in the `HUB_TOKEN` environment variable. Pass each `key="value"` as one argument; the quotes are part of the TOML value.

```
--json --strict-config --skip-git-repo-check --ignore-user-config --ignore-rules
[-m <model>] [-c model_reasoning_effort="<effort>"]
-c approval_policy="never"
-c sandbox_mode="workspace-write"      (without the turn: "read-only")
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
- With its shell removed, Codex can edit files but **can't read or list them**. The hub supplies `hub_list_files`, `hub_read_file` and `hub_search_files`.
- `~/.codex/AGENTS.md` still loads; no flag was found to stop it.
- Session id: `thread.started.thread_id`. Text: `item.completed` with `item.type` `agent_message`; the last is the final answer. Hub calls: `mcp_tool_call`. Edits: `file_change`.
- Success: `turn.completed` and exit code 0. Failure: `turn.failed.error.message`. Startup failures print only to stderr.
- Rejected edits appear only on stderr, as `patch rejected:`. Show them in the turn's events.
- An unknown thread prints `Error: ... no rollout found for thread id <id>` before any JSON. Known from Codex's source, not seen live.
- Limits aren't in the JSON output. After a turn, read `rate_limits` from the end of that thread's session record. Between turns, `codex app-server` answers `account/rateLimits/read` without a model turn. The two sources can differ by a second in the reset time.
- `.git/` is documented as read-only for Codex; not tested. `.hub/` is **not** protected, so the hub must check it when a turn ends.

### Antigravity 1.6.4

Environment: `AGY_CLI_DISABLE_AUTO_UPDATE=1`, and `TEMP` and `TMP` set to a private folder. Send the prompt on stdin as one line, `{"event":"user","message":{"content":"..."}}`, then close stdin.

```
agy --no-server --settings <file> --gemini_dir=<absolute private folder> --agent hubworker
  --input-format stream-json --output-format stream-json [--conversation <id>]
```

- Each agent's private folder is `<data folder>/antigravity/agents/<agent id>`. Start the program in its empty `work` folder, never in the project: there it loads the project's hooks and accepts a project agent with our agent's name. Nothing is written in the project.
- `config`, `work` and `tmp` are rebuilt every turn, and the file with the token is removed afterwards.
- `config/mcp_config.json`: `{"mcpServers":{"hub":{"serverUrl":"<hub>/mcp","headers":{"Authorization":"Bearer <token>"}}}}`.
- `config/agents/hubworker/agent.md` lists only `read_file`, `write_file` and `edit_file`, in every turn, with `excludeDefaultComponents: true` and `commandExecutionPolicy: off`.
- Settings: `toolPermission: "request-review"`, `allowNonWorkspaceAccess: false`, `sharedServer: "off"`; allow `mcp(hub/<tool>)` and `write_file(<project folder>)`, the last only with the turn; deny `command(*)`, `execute_url(*)`, `read_url(*)`, reading `config`, and writing to `.hub`, `.git` and the private folder. `useG1Credits: false` keeps paid credits unused.
- A conversation keeps the tools and text of the agent definition it started with, also when resumed under another agent name. So the definition is the same in every turn, and only the settings decide about writing. Tried with 1.6.4 and two models: in turns without the folder, `write_file` and `edit_file` were refused each time, also after a turn with it.
- Always pass settings: this PC's own Antigravity settings approve everything.
- `--gemini_dir` is undocumented. It keeps personal rules, skills, hooks and servers out, and holds the conversations, so reuse it on resume. Sign-in still works.
- With the normal temp folder, Antigravity could write anywhere under it despite the settings.
- Id: `conversation_id`. Text: `step_update` with `step_type: "agent_response"`. Tool calls: `step_type: "tool"`.
- Success means `result.status` is not `ERROR`, the exit code is 0 **and** `denied_actions` is empty. An action no rule covers ends the turn with `SUCCESS`, exit code 0 and `denied_actions`. A deny rule only gives a tool step with `state: "ERROR"`, and the turn continues.
- `init.tools` lists the shell even when it is removed, so it proves nothing.
- An unreachable hub gives no error. The sign of a connection is a file in `antigravity-cli/mcp/hub/` in the private folder.
- Lost session: exit code 1 and `conversation "<id>" not found`.
- Usage: `command.data.groups[].buckets[]` with `window` (`weekly` or `5h`), `remaining_fraction` and `reset_time`.
- "DONE" on a write isn't proof; the hub checks the folder.
