# 09: Connecting any agent

2026-12-26. Phase 4 tasks 1 and 2.

## Result

An agent that speaks the Agent Client Protocol (ACP) can be added with one small JSON file and no code. **No real agent has run through it yet**, only a stand-in program.

Ready-made definitions: Claude Code, Codex, Antigravity, OpenCode, Gemini CLI, Qwen Code, GitHub Copilot CLI, Qoder CLI, Devin and Grok Build. Start commands of the ACP agents come from their makers' documentation and the public ACP registry.

Cursor, Cline, Kilo and Goose have no definition yet, because their start commands couldn't be confirmed on their makers' pages.

## Changes

| File | What it does |
|---|---|
| `src/server/definitions.ts`, `src/agents/*.json` | Which agents exist, how to start them, suggested model levels |
| `src/server/adapters/acp.ts` | Runs any ACP agent |
| `src/server/adapters/process.ts` | Can now keep a program's input open for a conversation |
| `package.json` | Added `@agentclientprotocol/sdk` 2.16.1 (Apache-2.0), the protocol's own package |

## Architecture

```
 src/agents/*.json            built in
 <data folder>/agents/*.json  yours, and these win
            |
            v
      ACP adapter --starts--> agent program (one per agent, stopped after 10 idle minutes)
            |                    |-- file request -----> project folder only; writing needs the turn
            |                    |-- permission -------> approvals: "allow once" or "reject"
            |                    '-- hub tools --------> hub
            '-- session lost? starts a new one with a summary of the room
```

A definition inside a project is ignored, so a cloned repository can't make the hub start a program.

## Checks

- The build passes.
- 59 of 60 tests passed at first. The failure was in the test itself; after correcting it, 60 of 60 passed.
- Not run again after two later edits: type annotations in the adapter, and the made-up token in two test files. The full test suite was **not run**.

## Problems and limits

- An agent's own tools can write to the disk without asking. The coming agent check will label such agents **Own permissions**.
- If an agent exits by itself, programs it started can stay behind.
- ACP has no field for account limits, so these agents show "not reported".
- Some free OpenCode models use your prompts and code for training. The definition carries that warning.
- The suggested level for Gemini Helium (light) is the least certain one. You can change levels.

## Next

A real OpenCode run in a sample project, then the agent check.
