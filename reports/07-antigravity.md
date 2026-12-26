# 07: Antigravity connection

2026-12-26. Phase 4 task 3.

## Result

The hub has the code to start Antigravity, continue its session, limit what it may do and read its usage limits. **It has not finished a live turn through the hub's own code yet.** One live turn with the same settings, started by hand, worked.

## Changes

| File | What it does |
|---|---|
| `src/server/adapters/antigravity.ts` | Runs `agy` for one turn and reads its output |
| `tests/antigravity.test.ts`, `tests/fixtures/antigravity/` | 20 tests that replay recorded output with personal details removed |
| `docs/protocol.md`, `docs/design.md`, `docs/coordination.md` | Corrected for version 1.6.4 |

No packages were added.

## Architecture

```
 hub data folder                                  your project
 antigravity/agents/<agent>/                      (nothing of Antigravity's is written here)
   settings, agent definition, token  --> agy --> reads files; edits only with the turn
   work/  (empty, agy starts here)         |
   tmp/                                    +----> hub tools
```

- Each agent has a private folder in place of your own Antigravity settings. Its settings, start and temporary folders are rebuilt every turn.
- `agy` doesn't start in the project, because there it loaded the project's own hooks.
- It has no shell. Without the turn it can only read; with it, `.hub` and `.git` stay protected.
- Paid credits are switched off.
- A turn fails if `agy` used other settings, was refused an action no rule covers, or never reached the hub.

## Checks

- The build passes, and the 20 tests passed in one run. The full test suite was **not run**.
- Live, by hand: reading, creating and editing project files and a hub message worked. Writing to `.hub`, `.git`, the private folder and outside the project was refused, and so was reading the token.
- `agy usage --json` returned real figures.

## Problems and limits

- **Limits don't affect routing yet.** Antigravity reports limits per model group, and the hub only counts limits for a whole account. You are warned at 90%, but its agents aren't stopped in advance.
- Messages for being signed out and out of quota come from the program and its documentation; neither was seen live.
- During a turn the token is in a file that any program running as you can read.
- An agent with the turn can create `.agents/hooks.json` in the project, which your own Antigravity could run later. The hub should block or report this.

## Next

The remaining live checks are on `docs/test-list.md`.
