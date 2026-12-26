# Contributing to Agent Hub

Thanks for helping. Bug reports, documentation, new agent definitions and code are all welcome.

## Report a bug

Open an issue with:

- What you did, what you expected and what happened
- Your Windows, Node.js (`node -v`) and agent versions
- The hub's message, if there was one

Remove keys, private code and personal paths first.

## Report a security problem

Don't open a public issue. Use **Report a vulnerability** on the repository's **Security** tab. If that button isn't there, open an issue that only asks for a private contact, without details. [docs/security.md](docs/security.md) lists the limits that are already known.

## Set up

You need Windows 11, Node.js 26 or newer and Git. Fork the repository, then:

```powershell
git clone https://github.com/<your name>/HUB.git
cd HUB
npm install
npm run build
npm test
```

The tests use fake agents: no sign-in, no cost. They start many real programs and take a few minutes on a slow PC.

To try your copy next to a hub you already use, give it its own port and data folder:

```powershell
$env:AGENT_HUB_PORT = 4790
$env:AGENT_HUB_DATA = "$env:TEMP\agent-hub-dev"
npm start
```

There is no dev server. After a change to the web interface, run `npm run build` and reload the page. After a change to the server, restart the hub.

## Find your way

| Folder | Holds |
|---|---|
| `src/server` | The hub: rooms, tasks, turns, approvals, terminal |
| `src/server/adapters` | How each agent product is started and read |
| `src/agents` | Agent definitions, one JSON file each |
| `src/cli` | The `hub` command and the terminal interface |
| `src/web` | The browser interface |
| `src/client`, `src/shared` | Code and types both interfaces use |
| `tests` | Tests, with fake agents in `tests/fixtures` |

Read [docs/design.md](docs/design.md) first. [decisions.md](decisions.md) says why things are the way they are.

## Add an agent

An agent that speaks the Agent Client Protocol needs only a JSON file, no code. See [Agent definitions](docs/agents.md#agent-definitions). Put it in `src/agents/`, run `/check <agent>`, and paste the result and the agent's version into your pull request.

## Rules of the code

- Node runs the TypeScript directly: no enums, namespaces or parameter properties, and imports end in `.ts`.
- A state change and its event are written in one transaction.
- Time comes from the injected `now()`, so tests don't wait.
- Tests never call a real agent.
- The core never knows product names. Product details stay in adapters and definitions.
- When in doubt, deny. A change that lets a command run without approval needs a clear reason and a test.
- Keep new packages rare: maintained, widely used and with a permissive licence. Say why in the pull request.

## Send a change

1. For anything large, open an issue first, so nobody builds something that won't be merged.
2. Make a branch and keep it to one topic.
3. Add or update a test when behavior changes, and the page in `docs/` that describes it.
4. Run `npm run build` and `npm test`.
5. Open a pull request that says what changed, why, and how you checked it. Add a screenshot for changes you can see.

You don't need to add to `progress.md` or `reports/`; the maintainer keeps those.

You may use coding agents to write your change. You are responsible for it: read it, understand it and test it.

By contributing, you agree that your work is under the [MIT license](LICENSE).
