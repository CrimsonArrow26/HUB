# Phase 5: agents and IDEs you open yourself

### Task 1, parallel: local MCP program
**Files:** `src/cli/mcp-bridge.ts`, tests
**Produces:** `hub mcp`, which passes MCP between a program that supports only local servers and the hub

- [x] `tools behave the same through hub mcp as over HTTP`
- [ ] `hub not running gives a clear tool error, and it recovers when the hub starts`

### Task 2, parallel: command join
**Files:** `src/cli/agent.ts`, tests
**Produces:** `hub agent room|inbox|send|tasks|claim|plan|note|submit|check|block|run|output`, with `--json`

- [x] `an agent finishes a task using only commands`
- [x] `message text comes from stdin or a file, so quotes and line breaks survive`
- [x] `errors go to stderr with a non-zero exit code`
- [x] `these commands work only with an agent token, never the interface token`

### Task 3: connect a session
**Files:** `src/server/join.ts`, tests
**Produces:** `POST /api/rooms/:id/join`, returning setup steps: MCP address, `hub mcp` settings, or commands, plus a short instruction to paste into the agent

- [x] `setup steps work when pasted into PowerShell`, including a path with spaces
- [x] `steps show a token file path, never the token`; if an app can only take a token in its settings, the steps say so and use a token for that session alone
- [x] `disconnecting a session revokes its token`

### Task 4: joined status
- [x] `no hub call for 2 minutes shows the session as away`
- [x] `message to a joined session shows "Waiting for you to prompt it"`
- [ ] `silent session's lease expires and the task reopens`
- [x] `joined agents are always labelled Own permissions`

- [ ] `joined session cannot claim building work while another agent has the turn`

### Task 5: live check
- [ ] One IDE session through MCP and one command-only session each complete a task. Freebuff too, if the owner installs it.
