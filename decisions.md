# Decisions

## 2026-12-26 - The interface token lives in a file
The terminal and web interfaces must read it after a restart, so it is in `<data folder>/ui-token`, not the database. Agent tokens are stored only as hashes. A damaged file stops the hub with a message instead of being replaced silently.

## 2026-12-26 - The hub provides file reading tools
Codex reads files through its shell, so removing the shell leaves it blind. The hub adds `list_files`, `read_file` and `search_files`, limited to the agent's worktree. Alternative: keep Codex's sandboxed shell. Rejected because it runs commands without approval, can read files outside the worktree and can reach the hub directly.

## 2026-12-26 - UI direction
Chosen by the owner: Linear style, WCAG 2.1 AA, utilitarian voice, Lucide icons. Alternatives offered: Raycast, Stripe or Apple Native style; AAA; warm or direct voice; Tabler or hand-drawn icons. Details in `.ux-profile.md`.

## 2026-12-26 - Hub-run Claude uses --restricted and an explicit tool list
Without them, user and project hooks run commands even when Claude has no shell. `--restricted` alone still leaves subagent and other tools available. Command and evidence notes in `docs/protocol.md`.

## 2026-12-26 - Terminal UI as well as web UI
Requested by the owner after the plan was approved. Both use one client library and one API. The terminal UI comes first (Phase 4) because it makes the hub usable sooner; the web UI becomes Phase 5, and later phases move by one. Library: `ink`, approved by the owner. Alternative: hand-written ANSI drawing, which avoids a dependency but means owning input editing, wrapping and resizing.

## 2026-12-26 - Stop terminal processes by PID tree
`node-pty` 1.1.0 installs from its prebuilt binary on Node 26.15.1 and returns correct output and exit codes. Its `kill()` works, but a helper process prints `AttachConsole failed`. The hub will use `taskkill /T` on the PID it started. Alternative: `@lydell/node-pty`, not needed.

## 2026-12-26 - One terminal per command
Each command runs in its own ConPTY tab instead of one persistent shell. This gives reliable exit codes and no interleaved typing. Cost: `cd` and variables don't carry over.

## 2026-12-26 - Hub-run and joined agents
Both share one room. Hub-run agents can be woken; joined sessions can't. Chosen by the project owner over supporting only one kind.

## 2026-12-26 - Ask only for risky commands
A short exact list runs freely and everything else needs approval. Alternatives: approve everything, or never ask.

## 2026-12-26 - Built-in SQLite
`node:sqlite` avoids a native dependency. Alternative: `better-sqlite3`.
