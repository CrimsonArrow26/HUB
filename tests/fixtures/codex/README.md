# Codex fixtures

Recorded on 2026-12-26 with Codex 0.167.0-alpha.3.2 on Windows. Project paths were replaced with `C:\project`; the fake program puts the test's folder there.

| File | From |
|---|---|
| `first-turn.*`, `resumed-turn.jsonl` | Real turns with a real model |
| `hub-call-refused.jsonl`, `read-only-edits.*`, `api-error.jsonl`, `hub-down.stderr.txt` | The real program with an offline stand-in for the model. Lines about its missing model list were removed |
| `session-record.jsonl` | The last two `token_count` lines of a real session record, without plan and credit fields |
| `rate-limits.jsonl` | The app server's real answer to `account/rateLimits/read`, cut to the limits. The first line is shortened |
| `handwritten-*` | **Not recorded.** Written from messages in Codex's source at tag `rust-v0.167.0-alpha.3.1`, or for the unavailable model, from reports in its GitHub issues |

`fake-codex.mjs` replays them.
