# 21. Approval for hooks

2026-12-26

## What you can do now

Type `@claude add a hook that formats code after each edit`. When the agent is done, a card in the browser and in the terminal shows its name, the file and the exact change, with the command it would run. **Keep change** puts it in place and commits it as that agent. **Discard change** leaves it out, and your reason, if you give one, goes to the agent.

The same card appears when an agent changes such a file without being asked. This closes the gap named in report 20: an agent could leave a hook that your own Antigravity or Claude would run later.

## How it works

```
 agent proposes a hook ──────────────┐
 agent writes one itself ─ turn ends ┴─► saved in the hub ─► card ─┬─ keep ────► folder is free ─► file and commit
                              └─► file goes back to how it was     └─ discard ─► stays out
```

- At the start of a turn the hub records all files that can start programs: `.claude`, `.codex`, `.agents`, `.vscode`, `.husky`, `.mcp.json` and similar, also where Git ignores them. At the end it compares, saves the change, then puts the old files back.
- `hub_propose_hook` is a new tool for agents. It writes nothing and goes straight to the card.
- A kept change waits until no agent has the folder. If a file changed in the meantime, or can't be written, nothing is put in place and you are told.
- Links, binary files and changes over 100 KB can't be shown in full, so they can't be kept.
- Open cards survive a restart of the hub. Keeping one can be interrupted at any step and is finished at the next start.

## Changes

| Part | Files |
|---|---|
| Finding, comparing and restoring these files | `src/server/tool-files.ts` (new) |
| Taking out, keeping and discarding | `src/server/folder.ts`, table `hook_changes` in `src/server/migrations.ts` |
| Agent tool and instructions | `src/server/mcp.ts`, `src/cli/agent.ts` |
| API | `src/server/http.ts`, `src/client/` |
| Cards | `src/web/pages/Approvals.tsx`, `src/cli/ui/Approval.ts`, and the counts beside them |
| Tests | `tests/hooks.test.ts` (new), additions in the folder, MCP and approval key tests |

## Checked

- Full test run: 783 of 783, and the build.
- One earlier full run had a failure: a test in `tests/tasks.test.ts` passed its 30-second limit while the PC was busy. It put 320 tasks in one room; it now uses a room for each state and checks the same cases.
- With the real Claude: it was asked for a formatting hook, proposed it in 21 seconds, and the browser kept it. The file and a commit by `claude` were there afterwards.
- The first live try failed. Claude refuses to change its own settings without asking, and one started by the hub can't ask. That is why `hub_propose_hook` exists.
- The card at 375 and 1280 pixels: nothing wider than the page.

## Not proven, and limits

- Codex, Antigravity and OpenCode haven't been asked for a hook in a live run.
- The terminal card was checked by automated tests, not by eye.
- Agents the hub starts still don't run project hooks. A hook you keep works in tools you open yourself.
- A script elsewhere in the project that a hook starts can change without a card. The same goes for tools whose folder the hub doesn't know.
- If an agent writes a hook itself, the file is in the folder until its turn ends.
