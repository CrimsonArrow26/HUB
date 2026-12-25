# Phase 8: recovery, demo, README

### Task 1: restart recovery
**Files:** `src/server/recover.ts`, `tests/recover.test.ts`
- [ ] `interrupted turn is marked and its messages are delivered again`
- [ ] `interrupted command is marked and never rerun`
- [ ] `pending approval is still pending after restart`
- [ ] `submitted commit without a status update is found, not repeated`
- [ ] `turn held at the crash is recovered, and unfinished changes are committed under that agent's name`
- [ ] `note recorded but not yet written to its file is written once`
- [ ] `leftover processes are stopped only if PID and start time both match`

### Task 2: crash tests
**Files:** `tests/e2e/crash.test.ts`
- [ ] Kill a real hub process mid-turn, mid-claim and mid-command, 20 times in total at varied moments. Each time: no message lost, no task owned twice, no command run twice.

### Task 3: final check
- [ ] Run the end-to-end check in `docs/design.md` with real agents, from the terminal UI and again from the web UI.

### Task 4: README
- [ ] Setup, screenshots, architecture, measured results, known limits from `docs/security.md`. Only numbers that were measured.
