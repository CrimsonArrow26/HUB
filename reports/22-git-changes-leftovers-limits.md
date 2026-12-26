# 22. Git changes, leftover programs, account limits and setup

2026-12-26

## What changed for you

| Before | Now |
|---|---|
| Every change to Git settings during a turn was undone | Harmless ones stay, and everyone in the room is told, for example: `builder changed this project's git settings: remote.origin.url is now https://example.com/shop.git.` |
| Git hooks an agent added were undone | They wait on the approval card, like other hooks. Agents can also propose one with `hub_propose_hook` |
| Programs an agent started could stay behind when it exited | They are ended with it, after 2 seconds to finish. If the hub crashes, Windows ends them |
| Agents connected through ACP always showed "Not reported" | Limits are shown for those that offer them. Report 09 said ACP has no field for this; it has an experimental one |
| `npm link` was a line in the README | `npm run setup` says what it will do and asks first |

## Which Git changes stay

- **Stay and are announced:** remotes and their addresses, branch tracking, your Git name and email, and a few pull, push and merge preferences. Passwords in an address are never shown.
- **Wait for you:** hooks, `info/exclude`, `info/attributes` and every other setting. Many of those can start a program, such as `core.fsmonitor`, `credential.helper` or an alias. If one file has both kinds, you decide about the whole file.
- **Put back, and you are told:** linked folders inside `.git`, grafts, alternates and a settings file Git can't read. In a linked worktree, hooks and the settings that would wait for you are put back too.

## How it works

```
 turn ends ─► compare .git settings ─┬─ harmless ────────► stays ─► message to the room
                                     ├─ can start or hide ► taken out ─► approval card
                                     └─ can't be shown ───► put back ─► message to you

 hub ─► agent program ─► whatever it starts      all in one Windows job object
         exits ─► 2 seconds ─► the rest is ended
```

| Part | Files |
|---|---|
| Sorting Git changes | `src/server/git-changes.ts` (new), `folder.ts`, `git.ts`, `tool-files.ts` |
| Ending leftovers | `src/server/adapters/job.ts` (new), `process.ts`, `codex.ts` |
| Limits over ACP | `src/server/adapters/acp.ts` |
| Agent check | `src/server/check.ts` |
| Setup | `src/cli/setup.ts` (new), `src/cli/main.ts`, `package.json` |
| Texts | `prompt.ts`, `mcp.ts`, both approval cards |

## Checked

- Full test run: 792 of 792, and the build.
- The first full run had one failure. The agent check stopped an agent before looking for commands it had started for later, and stopping now ends those too, so the check missed one. It now looks before it stops the agent.
- `npm link` into a temporary folder: `hub help` worked from another folder. It was not run for this PC's real npm folder.
- OpenCode 2.6.7 was asked what it offers. It doesn't offer account limits, so it still shows "Not reported".

## Not proven, and limits

- No real ACP agent that reports limits was found; this was tested with a fake one.
- Git changes were made by the tests, not by a real agent.
- The new card text was not looked at in a browser. Only its words changed.
- Ending leftovers uses a part of Node that is still experimental (`node:ffi`). Without it, the hub works as before this change.
- A program that needs more than 2 seconds after its agent has exited is cut off. An agent that updates itself in the background may need to be opened once by you to finish.
- Other Git changes, such as new tags or branches, are not announced.
