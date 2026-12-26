# Antigravity fixtures

Paths, conversation ids and error ids were replaced, and the tool list in `init`, which is the same for every agent, was cut to three names.

| File | From |
|---|---|
| `resumed-turn.jsonl` | A real resumed turn, version 1.6.3, 2026-12. The middle and end of the answer were cut because they repeated local paths |
| `denials.jsonl` | A real turn, version 1.6.4, 2026-12-26. It was told to try forbidden files. The last refusal ended the turn with `SUCCESS` and `denied_actions` |
| `session-lost.jsonl`, `unknown-model.jsonl`, `broken-start.*` | The real program, version 1.6.4, failing before it asked a model |
| `usage.jsonl` | The real answer to `agy usage --json`, version 1.6.4 |

**Not recorded:** being signed out and running out of quota. The tests use messages found inside the program (`authentication required`, `You are not logged into Antigravity.`, `Model quota reached`, `You have exhausted your quota on this model.`), so their exit codes and the way they arrive are assumptions.

`replay.mjs` replays them.
