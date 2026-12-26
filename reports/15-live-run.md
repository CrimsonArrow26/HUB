# 15: First run with real agents

2026-12-26. The live checks of phases 2 and 4.

## Result

Claude, Codex, Antigravity and OpenCode worked together through the hub on a small sample project. Two tasks went from plan to done, and nobody had to step in.

| Task | Planned | Built | Reviewed | Tested | Time |
|---|---|---|---|---|---|
| Percent discount | Claude (Haiku) | Antigravity | Codex | Claude (Haiku) | about 60 s |
| Item count | Claude (Haiku) | OpenCode, free DeepSeek model | Codex | Claude (Haiku) | about 50 s |

- Each task took four turns, and none was wasted.
- The first task was merged into `main`, where all 5 of its tests pass. The second is finished on the room's branch.
- A question sent to one agent was answered in 4 seconds.

## Agent check

| Agent | Label |
|---|---|
| Claude Code 2.1.358 | Hub-controlled |
| Codex 0.167.0-alpha.3.2 | Hub-controlled |
| Antigravity 1.6.4 | Hub-controlled |
| OpenCode 2.6.7, as it comes | Own permissions: it ran a command without asking, and could write outside its folder |
| OpenCode 2.6.7, with the settings below | Hub-controlled |

## Changes

| Where | What |
|---|---|
| `src/server/http.ts` | A new agent's usage limits show at once, not after up to 5 minutes |
| `docs/agents.md` | How to set up OpenCode so the hub controls it |

**On this PC, inside Agent Hub's own folder only** (`%LOCALAPPDATA%\agent-hub`):

- `tools\opencode-2.6.7`: the official release named in the ACP registry. Its SHA-256 matched.
- `tools\opencode-home`: its settings and data. `shell` is denied by a policy, which a project's own settings can't undo. Edits ask the hub, other folders are off limits, and updates and its background service are off.
- `agents\opencode.json`: tells the hub where all this is.

To remove OpenCode, delete those three. PATH and your other settings are unchanged.

## Architecture

Unchanged. OpenCode needed no code: only a definition file and its own settings.

## Problems and limits

- As it comes, OpenCode starts a background service that stays after the hub closes. The settings above turn it off. Another PC needs the same settings; the agent check shows when they are missing.
- Free models may keep prompts and code, so I used only the made-up sample project.
- The changes were tiny. Large tasks, long sessions, running out of quota and being signed out haven't been tried with real agents.

## Next

Phase 5: sessions and apps you open yourself.
