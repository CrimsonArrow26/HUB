# 18. Web interface and merged test run (Phase 7)

2026-12-26

## What it does

`hub web` opens the hub in the browser, signed in. You can create a room, add agents, set a goal, follow the work, answer approvals, type into running commands, read notes and changes, and merge.

| Page | Pattern | Holds |
|---|---|---|
| Rooms, Create room | List, Form | All rooms with search; a new room for a project folder |
| Activity | Activity feed | A pane for each working agent, messages, approvals, and sending messages |
| Tasks | Board | Tasks by stage. A panel shows plan, summary, changes, size, agent and why; assign and reopen |
| Commands | Split pane | Every command, live output, typing, stop |
| Agents, Add agent | List, Form | Status, control label, limits with reset time and age; model, effort, level; check results; steps to connect your own session |
| Notes | Detail with tabs | The six shared files, newest entry first |
| Settings | Settings | Room limits, commands you always allow, project folder, ending the work |

## Changes

| File | Purpose |
|---|---|
| `src/web/App.tsx` | Sign-in, addresses, room layout, notices for approvals, pause and lost connection |
| `src/web/ui.tsx` | Shared parts: buttons, fields, overlays, confirmation, loading, empty and error states |
| `src/web/pages/*` | One file per page |
| `src/web/styles.css` | Light and dark, one accent, borders instead of shadows |
| `src/server/http.ts` | Serves the built files; refuses a room for a folder that doesn't exist |
| `src/client/turns.ts` | Agent output as lines, moved from the terminal interface so both use it |
| `vite.config.ts`, `src/web/tsconfig.json` | `npm run build` now checks types and builds the page into `dist/web` |
| `tests/join.test.ts`, `tests/client.test.ts` | 17 new tests for phases 5 to 7 |

`@fastify/static` was removed again. The hub reads the few built files at start and serves exactly those, so no request can name another file.

## How it fits

```
Browser ── src/web (React, xterm.js)
              │
Terminal ─ src/cli (ink)
              │
          src/client: API, live state, wording
              │ HTTP and WebSocket, 127.0.0.1 only
             hub ── agents, shared terminal, project folder
```

## Safety

- The sign-in code works once, for two minutes, and leaves the address bar before anything else happens. The key is kept in the page's own storage, not a cookie.
- The page may load and run only the hub's own files. Agent text is always shown as text.
- Approvals show hidden characters as codes. Clicks in the first half second don't count.
- Command output can't answer the terminal's own questions, which would reach the command as if you had typed it.

## Checked

**Automated:** first run 736 of 741. Four failures came from tests that expected the old "add agent" answer, one was a timeout under load. After updating them and adding 17 tests: **758 of 758**.

**In headless Chrome with a real hub**, at 375, 768 and 1280 px, light and dark: no sideways scrolling, no control under 44 px, no page errors. Working: sign-in once, HTML shown as text, approve, deny with a reason, typing into a command, stop, focus kept in panels and given back, level change, connect and disconnect a session, pause and resume, kept drafts, phone menu, lost connection. A command printing endlessly: slowest frame 14 ms, stopped in half a second.

**`ux-audit`:** passes after the fixes below. Text contrast is at least 5.5:1, control borders 3.1:1.

**Found and fixed:**
- Leaving Notes emptied the whole page. Pages now also have an error screen.
- On a phone, a tall approval could not be scrolled to its command
- The phone menu opened out of sight on a scrolled page
- Form errors disappeared as soon as they showed
- A room could be created for a folder that doesn't exist

## Limits

- The two panes were checked with made-up data, not with two agents really working.
- Keyboard use was checked for panels, forms and the terminal view, not for every control. No screen reader was used.
- Room limits can be read but not changed.
- The add page says when a product isn't found, but not how to install it.
- The room list has search but no pages.
- Tools that write into the project between turns, such as Claude Code hooks that keep a file in `.claude/`, make the hub pause the room. Add such files to `.gitignore`.

## Next

Recovery after a crash, crash tests and the README.
