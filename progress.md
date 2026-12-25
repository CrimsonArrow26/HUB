# Progress

## 2026-12-26 02:27 - Design docs and phase plans
- **Asked:** plan a shared space where Claude Code, Codex and Antigravity work together, with a shared terminal; then add a terminal UI beside the web UI
- **Changed:** new repo; design, protocol, security and eight phase plans in `docs/`; `CLAUDE.md`, `decisions.md`
- **Checked:** `node-pty` 1.1.0 on Node 26.15.1: output, exit codes and stopping all worked. No product code yet, so there is no build to run
- **Problems:** `node-pty`'s own `kill()` prints an `AttachConsole failed` error; the hub will stop processes by PID tree
- **Next:** finish the headless tests for the three agent CLIs, then Phase 1
