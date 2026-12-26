# Phase 6: terminal UI

### Task 1: shared client and `hub` command
**Files:** `src/client/{api,store}.ts`, `src/cli/{main,launch}.ts`, `package.json` `bin`, tests
**Produces:** `connectRoom({ url, token, roomId }): RoomClient` with live state, reconnect by sequence number, and one method per API action; `ensureHub(config): Promise<{ url, started }>`

- [x] `reconnect resumes without gaps or duplicates`
- [x] `hub starts one server when two terminals open together`
- [x] `closing the interface leaves the hub running`
- [x] `hub status --json prints valid JSON only`
- [ ] `output to a pipe prints help and exits`

### Task 2, parallel: feed, status line, input
**Files:** `src/cli/ui/{App,Feed,StatusLine,Input}.tsx`, `src/cli/commands.ts`, `src/cli/sanitize.ts`, tests

- [x] `@name sends a direct message; plain text goes to the room`
- [x] `unknown @name or /command explains itself and keeps the typed text`
- [x] `control characters are removed; text and line breaks stay`
- [ ] `layout holds at 60 and 160 columns`
- [ ] `pasting several lines does not send early`

### Task 3, parallel: approvals and command output
**Files:** `src/cli/ui/{Approval,RunView}.tsx`, tests

- [x] `approval shows agent, folder and full command, even when long`
- [ ] `keys within 500 ms, or with text in the input, approve nothing`
- [ ] `approval settled in another window closes here`
- [ ] `Esc leaves the output view without stopping the command`

- [x] `every agent shows its control label, in words and not only colour`
- [ ] `adding an Own permissions agent explains it and asks once`

- [ ] `two working agents get two panes; one gets none`
- [ ] `panes fit side by side at 160 columns; at 60, Tab switches between them`
- [x] `each task shows its size, assigned agent and the reason`
- [x] `usage shows percent, reset time and age, or "Not reported"`
- [x] `status line shows who has the turn and who is waiting`

### Task 4: live check
- [ ] Run a goal from `hub` in Windows Terminal, including an approval, Ctrl+C and a window resize.
