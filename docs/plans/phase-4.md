# Phase 4: any agent the hub can start

Read `docs/agents.md` first. Comes after Phase 3 because permission requests need the approval system.

### Task 1: agent definitions
**Files:** `src/server/definitions.ts`, `src/agents/*.json`, `tests/definitions.test.ts`
**Produces:** `loadDefinitions(dataDir): { get(id); list() }`; `detect(definition): Promise<{ path; version } | null>`

- [ ] `a new ACP agent works from a JSON file alone`
- [ ] `owner's definition wins over the built-in one with the same id`
- [ ] `broken definition is reported by file name and the others still load`
- [ ] `definition inside a project folder is ignored`
- [ ] `command that is a .cmd file starts with its arguments unchanged`, including spaces and `&`

### Task 2, parallel: ACP adapter
**Files:** `src/server/adapters/acp.ts`, `tests/acp.test.ts`, `tests/fixtures/fake-acp-agent.mjs`

- [ ] `first turn passes the project folder and hub server, and returns the reply`
- [ ] `resume, then load, then new session with a summary, depending on what the agent offers`
- [ ] `replayed history is not shown as new messages`
- [ ] `agent without HTTP support gets the local hub mcp program`
- [ ] `permission request reaches approvals, and the answer is never allow_always`
- [ ] `cancelling a turn answers open permission requests as cancelled`
- [ ] `file request outside the project folder is refused, and so is a write without the turn`
- [ ] `auth_required pauses the agent with sign-in steps`
- [ ] `agent that writes junk, hangs or exits fails its turn and leaves the hub running`
- [ ] `model and thought level are set through the agent's own options, if it has them`
- [ ] `context size and cost are recorded when sent`
- [ ] `idle agent is stopped after 10 minutes and resumes on its next turn`

### Task 3, parallel: Antigravity adapter
**Files:** `src/server/adapters/antigravity.ts` and test. Same list as the Claude adapter, plus:

- [x] `SUCCESS with denied_actions is a failure`
- [x] `owner's global settings are never used`
- [x] `workspace files never appear in git status, and existing entries are kept`
- [x] `usage reads agy usage --json`, and gives null if the format is unknown
- [x] `TEMP and TMP point to the agent's private folder`

### Task 4: agent check and control labels
**Files:** `src/server/check.ts`, `tests/check.test.ts`; fixtures that behave well, ask first, and run commands without asking

- [ ] `each fixture earns the right label`
- [ ] `agent that lies about its result is judged by the disk`
- [ ] `new version or changed definition drops the label to Own permissions`
- [ ] `Own permissions agent cannot start until the owner confirms it`

### Task 5: live check
The owner approved installing the OpenCode CLI for this. Download the official release named in the ACP registry into `%LOCALAPPDATA%\agent-hub\tools`, check its SHA-256 against the registry, and change no global settings or PATH.

- [ ] Run the check on OpenCode with a free model, in a sample project with nothing private in it.
- [ ] Three agents from different companies, one of them through ACP, finish a task together.
