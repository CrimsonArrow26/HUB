# Progress

## 2026-12-26 02:33 - Hub database, events and identity (Phase 1, tasks 1 and 2)
- **Asked:** build Agent Hub to the approved plan
- **Changed:** project setup; `src/server/{config,db,migrations,events,auth}.ts`; `src/shared/types.ts`; tests; commands in `CLAUDE.md`
- **Checked:** typecheck and build pass; 17 of 17 tests pass
- **Problems:** starting several hubs at once on a new data folder sometimes failed with `database is locked`. `openDb` now retries; the subagent then saw 90 of 90 starts succeed. That check is not in the test suite
- **Next:** rooms, messages and tasks; Antigravity result

## 2026-12-26 02:32 - Codex headless result, GitHub repository
- **Asked:** commit and push finished work, creating a GitHub repository if there isn't one
- **Changed:** working Codex command in `docs/protocol.md`; file reading tools added to the contracts and the Phase 2 plan, because Codex can't read files without its shell; private GitHub repository created
- **Checked:** Codex 0.167.0-alpha.3.2 headless: calls hub tools, resumes, has no shell, can't write outside its folder. Docs only, so no build was run
- **Problems:** `~/.codex/AGENTS.md` can't be kept out of hub-run Codex sessions
- **Next:** Antigravity result, then review the database and identity code

## 2026-12-26 02:31 - UX profile and Claude headless result
- **Asked:** run the UI/UX setup for this project
- **Changed:** added `.ux-profile.md`; UI/UX section in `CLAUDE.md`; `lucide-react` added to the approved list in `docs/design.md`; working Claude command in `docs/protocol.md`; extra tests in the Phase 2 plan
- **Checked:** Claude 2.1.358 headless: calls hub tools, resumes, has no shell, stays in its folder. Docs only, so no build was run
- **Problems:** whether a project's `CLAUDE.md` loads under `--restricted` is unproven
- **Next:** Codex and Antigravity results, then review the database and identity code

## 2026-12-26 02:27 - Design docs and phase plans
- **Asked:** plan a shared space where Claude Code, Codex and Antigravity work together, with a shared terminal; then add a terminal UI beside the web UI
- **Changed:** new repo; design, protocol, security and eight phase plans in `docs/`; `CLAUDE.md`, `decisions.md`
- **Checked:** `node-pty` 1.1.0 on Node 26.15.1: output, exit codes and stopping all worked. No product code yet, so there is no build to run
- **Problems:** `node-pty`'s own `kill()` prints an `AttachConsole failed` error; the hub will stop processes by PID tree
- **Next:** finish the headless tests for the three agent CLIs, then Phase 1
