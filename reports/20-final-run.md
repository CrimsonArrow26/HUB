# 20. Final run, review and README (Phase 8, tasks 3 and 4)

2026-12-26

## Result

Agent Hub works from start to finish with real agents: goal, plan, build, review, test, approval, crash and merge. All eight phases are built. What hasn't been tried is listed below.

## Final run

A sample project, with Claude (planner and builder), Codex (builder) and Antigravity (reviewer and tester).

| Step | Result |
|---|---|
| Goal and a second task typed in the terminal interface | Planned by Claude, then built by Codex and Claude |
| Two agents working at once | Two panes in the browser |
| `npm install` | Waited for approval, approved by click |
| `npm test` | Ran without asking |
| `git status --short` | Waited, denied by click. Only plain `git status` runs without asking |
| Hub killed during the first build | Restarted. Both agents went on. One commit per task |
| The same task entered twice by mistake | Claude noticed while planning and blocked the second |
| Merge by click | On `main`, 14 of 14 project tests pass |

12 turns ran, 2 of them cut off by the kill and then repeated. The step with a session you open yourself was done earlier, see [16](16-sessions-you-open.md).

## Independent review

A separate agent reviewed phases 5 to 8. All nine findings were real and are fixed.

| Finding | Fix |
|---|---|
| `hub web` could start a planted `rundll32.exe` from the project folder and hand it a sign-in link | Full path to the Windows program |
| In the terminal, a long command could hide how it starts | Shown in parts; can be allowed only after the last |
| In the browser, a double-click could approve the next request unread | All requests wait again when one leaves |
| Ctrl+A, "start of line", meant "always allow" | Keys with Ctrl or Alt are ignored |
| `/add` showed a product's data notice only after adding it | Shown first, then asks |
| A dev server vanished from the list after 100 later commands | What runs or waits is always listed |
| `hub` right after `hub stop` joined the stopping hub | `hub stop` waits; `hub` waits and starts a new one |
| "End work" promised something the hub refuses | It names the agent to stop first |
| Control labels on the open Agents page could be out of date | Loaded again when an agent's status changes |

The final run itself showed one more: an open window kept saying "Not started" after work began. Fixed.

The review also found promises in the documents that aren't built. The documents now say so:
- Neither interface can change the room limits.
- The public registry of agents isn't shown.
- Sessions you open have no pane, and panes don't include command output.
- Merging lists tasks, not a summary of the changes.

## Changes

`src/cli/{main,launch,commands}.ts`, `src/cli/ui/{App,Approval}.ts`, `src/client/{api,store}.ts`, `src/server/{approvals,folder,http,mcp}.ts`, `src/web/pages/{Approvals,Agents,Settings}.tsx`, `tests/approval-keys.test.ts` and additions to two test files, `README.md`, `docs/`.

## Architecture

```
 Browser ─┐
 Terminal ┤ src/client: API, live state
          ▼
   src/server/http.ts ── auth ── events ──► SQLite
          │
   rooms · messages · tasks · router · notes · usage
          │
   scheduler ──► adapters: Claude, Codex, Antigravity, ACP
   approvals ──► policy ──► terminal (one per command)
   folder ─────► git (turns, commits, merge)
          ▲
   mcp.ts ◄── agents, "hub mcp", "hub agent"
```

## Checks

- `npm test`: **767 of 767**
- `npm run build` passes, and passed in a fresh clone before the review fixes
- The `hub` command works when installed for all folders (tried in a separate folder, nothing installed on this PC)
- Six quick clicks with two requests waiting approved only the first
- Not tested by themselves: the full path for opening the browser, the wait after `hub stop` while agents work, and the last two rows of the table

## Not proven

- A real IDE connected
- Large projects, long sessions, a usage limit running out midway, an agent that is signed out
- One agent asking a helper, and changing the model in the middle of a session, with real agents
- Windows Terminal itself, and resizing its window
- Screen readers

## Next

Try it on a real project, starting with something small.
