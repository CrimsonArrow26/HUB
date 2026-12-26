# 17. Terminal interface (Phase 6)

2026-12-26

## What it does

`hub` in a project folder opens the room, and starts the hub in the background if needed. The history scrolls in the terminal as usual. Below it are the approval or question, the input, and a status line with every agent, its fullest usage limit, who has the project folder and who waits.

When two or more agents work, each gets a pane. Below 40 columns per pane, Tab switches between them. With one agent, its last three lines show instead.

## Changes

| File | Purpose |
|---|---|
| `src/client/api.ts` | One method per hub address, for both interfaces |
| `src/client/store.ts` | `connectRoom`: live state of a room. After a lost connection it goes on from the last event number |
| `src/client/describe.ts` | The words both interfaces use for statuses, limits and the folder |
| `src/shared/text.ts` | Removes control codes from agent text. Commands waiting for approval show hidden characters as codes instead, so nothing in them is invisible |
| `src/cli/main.ts`, `launch.ts` | `hub`, `hub web`, `hub status --json`, `hub send`, `hub stop` |
| `src/cli/commands.ts` | All `/` commands, apart from the drawing so they can be tested |
| `src/cli/ui/*` | Drawing with ink. Written without JSX, so it runs without a build step |
| `src/server/http.ts` | `/api/status`, `/api/stop`, one-time sign-in links for the web interface, and recent agent output in the room |

Beyond the design's command list: `/task`, `/start`, `/type`, `/end`, `/deny`, `/diff`, `/reopen`, `/keep` and `/close`.

New packages (approved): `ink`, `react`; and for the web interface next, `react-dom`, `@xterm/xterm`, `@xterm/addon-fit`, `lucide-react`, `@fastify/static`, `vite`, `@vitejs/plugin-react` and React's types. `npm audit` finds no known problems.

## How it fits

```
Terminal (ink) ─┐
                ├─ src/client (API + live state) ──HTTP and WebSocket──► hub
Web (next)     ─┘
```

Neither interface has rules of its own. The hub decides everything.

## Safety

- `y`, `n` and `a` answer an approval only while the input is empty, and not in its first half second.
- `/add` for a product that keeps its own permissions explains that and asks first.
- `hub stop` refuses while agents or commands run, unless forced.

## Checked

In a real pseudo-terminal at 60, 80 and 100 columns: agent list with control labels, usage with reset times, a mistyped command kept for correction, connect steps, a full task followed live, an approval answered with `y`, Ctrl+C leaving the hub running, two terminals opened together starting one server, `hub stop`.

`npm run build` passes. **Automated tests were not run.**

**Found and fixed:** long setup commands were broken into lines and would not paste correctly; PowerShell can drop a bare `--` from the `mcp add` commands.

## Not proven

Two panes with two agents really working, resizing the window, and Windows Terminal itself. They are on the test list.
