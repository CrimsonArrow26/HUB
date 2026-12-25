# Agent Hub

Local Windows app that puts Claude Code, Codex and Antigravity in one room to build code together, with a task board, a shared terminal and your approval for risky commands.

Read `docs/design.md` first, then `docs/protocol.md` and `docs/security.md`. The current phase plan is in `docs/plans/`.

## Stack

Node 26 running TypeScript directly, built-in `node:sqlite`, Fastify, MCP over HTTP, `node-pty`, React and Vite, Vitest.

## Commands

Added when Phase 1 creates `package.json`.

## Conventions

- Server TypeScript uses only syntax Node can strip: no enums, namespaces or parameter properties. Import with the `.ts` extension.
- A state change and its event are written in one transaction.
- Time comes from an injected `now()` so tests don't sleep.
- Automated tests use the fake adapter and temporary folders. They never call a real agent.
- Never add a dependency that isn't in the approved list in `docs/design.md` without asking.

## Subagents

- Build with subagents. Agree the contracts first; parallel subagents never edit the same file.
- Subagents don't commit. The main session reviews, runs every check, then commits.
- Open the watch-agent terminal window only when two or more subagents run at the same time, one window each. Don't open one for a single subagent. This replaces the global rule for this project.
