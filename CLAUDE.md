# Agent Hub

Local Windows app that puts coding agents from any company in one room to build code together, with a task board, a shared terminal and your approval for risky commands.

Read `docs/design.md` first, then `docs/coordination.md`, `docs/routing.md`, `docs/protocol.md`, `docs/agents.md` and `docs/security.md`. The phase plans in `docs/plans/` are finished.

## Stack

Node 26 running TypeScript directly, built-in `node:sqlite`, Fastify, MCP over HTTP, `node-pty`, React and Vite, Vitest.

## Commands

Run these side by side before every commit:

- `npm run build` (types, then the web interface into `dist/web`)
- `npm test` (only in merged runs, see Conventions)

`npm start` runs the hub. `node src/cli/main.ts` is the `hub` command. `npm run dev` does not exist: rebuild and restart the hub to see web changes.

Settings: `AGENT_HUB_PORT`, `AGENT_HUB_DATA` (data folder), `AGENT_HUB_CODEX` (path to `codex.exe`).

## Conventions

- Server TypeScript uses only syntax Node can strip: no enums, namespaces or parameter properties. Import with the `.ts` extension.
- A state change and its event are written in one transaction.
- Time comes from an injected `now()` so tests don't sleep.
- Don't run tests after every change. Add checks to `docs/test-list.md`, merge similar ones, and run them together after a major change. Run only `npm run build` before each commit. This overrides the global rule about running tests before a commit.
- Automated tests use the fake adapter and temporary folders. They never call a real agent.
- The owner has approved adding packages without asking, for this project (2026-12-26). Pick the recommended option: official or widely used, maintained, with a permissive licence. Check the exact name, publisher and install scripts first, add it to the list in `docs/design.md`, and record the reason in `decisions.md`.

## Work log

`progress.md`, `reports/` and `docs/plans/` stay on the maintainer's PC: Git ignores them, so they are not in commits and may be missing in your copy. If they are missing, don't create them and skip the rules about them. Never add them back with `git add -f`. Don't link to them from other files.

## Reports

After each finished piece of work, add `reports/NN-name.md` and a row in `reports/README.md`, which lists the sections. Include all changes, the architecture, real check results and anything that failed or is unproven. This is in addition to `progress.md`.

## Subagents

- Build with subagents. Agree the contracts first; parallel subagents never edit the same file.
- Subagents don't commit. The main session reviews, runs every check, then commits.
- Run subagents in the background. Never open terminal windows for them. This replaces the global rule for this project.

## UI/UX skills

Taste, a11y, bans, voice, and icon library for this project live in `.ux-profile.md`.
Run `setup-ui-ux-skills` again only to change those defaults.
Before UI or microcopy work, read `.ux-profile.md`, then the matching domain skill (page-patterns, viewports, forms, surfaces, loaders, empty-states, copy, motion).
Before creating a new page, read `page-patterns` and name the pattern. Do not write page markup until the pattern is named.
Layouts must pass `viewports` at 375px and 1280px.
Before finishing UI, run `ux-audit`.
