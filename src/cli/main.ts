#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { basename, relative, isAbsolute, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { Api } from '../client/api.ts';
import { systemProgram } from '../server/adapters/process.ts';

const HELP = `Agent Hub: a room where coding agents from different products work on one project.

  hub                       Open the room of the project in this folder
  hub web                   Open the web interface in the browser
  hub status [--json]       Show whether the hub runs, and which agents work
  hub send <@name|all> <text>   Send a message from a script
  hub stop [--force]        Stop the hub. It refuses while agents or commands run, unless forced
  hub mcp --session <file>  Local MCP server for a session you connect
  hub agent help            The hub's tools as commands, for agents that can't use MCP
  hub setup                 Make "hub" work in every folder. It asks first
  hub help                  Show this text

"hub" needs a terminal it can draw in.`;

async function main(args: string[]): Promise<number> {
  const [name] = args;
  // Agents get only these two, which never read the owner's key.
  if (name === 'agent') return (await import('./agent.ts')).runAgentCommand(args.slice(1));
  if (name === 'mcp') {
    const [{ readSession }, { runBridge }] = await Promise.all([import('./connection.ts'), import('./mcp-bridge.ts')]);
    const { values } = parseArgs({ args: args.slice(1), options: { session: { type: 'string' } } });
    await runBridge(readSession(values.session));
    return 0;
  }
  if (name === 'setup') return (await import('./setup.ts')).setUpHere();
  if (name === 'help' || name === '--help' || name === '-h') return say(HELP);

  const { values, positionals } = parseArgs({
    args, allowPositionals: true, options: { json: { type: 'boolean' }, force: { type: 'boolean' } },
  });
  const [command, ...words] = positionals;
  const [{ loadConfig }, { ensureHub, findHub, waitUntilGone }] = await Promise.all([import('../server/config.ts'), import('./launch.ts')]);
  const config = loadConfig(process.env);

  switch (command) {
    case undefined: {
      if (!process.stdin.isTTY || !process.stdout.isTTY) return say(HELP);
      const { api, started } = await ensureHub(config);
      return openRoom(api, started);
    }
    case 'web': {
      const { api } = await ensureHub(config);
      const room = findRoom((await api.status()).rooms, process.cwd());
      const { path } = await api.signInLink();
      openLink(`${api.url}${path}${room ? `&room=${room.id}` : ''}`);
      return say(`Opening ${api.url} in your browser.`);
    }
    case 'status': {
      const api = await findHub(config);
      const status = api && (await api.status());
      if (values.json) return say(JSON.stringify({ running: status !== null, ...(api && { url: api.url }), ...status }));
      if (!status) return say('The hub is not running. "hub" starts it.');
      const lines = status.rooms.map((room) =>
        `${room.name}  ${room.projectPath}\n  ${room.pausedReason !== null ? `Paused: ${room.pausedReason}` : room.working.length ? `Working: ${room.working.join(', ')}` : 'Nobody is working'}`);
      return say([`The hub is running at ${api!.url}.`, ...(lines.length ? lines : ['No rooms yet.'])].join('\n'));
    }
    case 'send': {
      const [to, ...text] = words;
      if (!to || text.length === 0) return fail('Say who and what, such as: hub send @claude "Check the tests".', 2);
      const api = await findHub(config);
      if (!api) return fail('The hub is not running. "hub" starts it.');
      const room = findRoom((await api.status()).rooms, process.cwd());
      if (!room) return fail('There is no room for this folder. "hub" makes one.');
      await api.send(room.id, to.replace(/^@/, ''), text.join(' '));
      return say('Sent.');
    }
    case 'stop': {
      const api = await findHub(config);
      if (!api) return say('The hub is not running.');
      const { rooms } = await api.status();
      const busy = rooms.flatMap(({ working, running }) => [...working, ...running]);
      if (busy.length > 0 && !values.force) {
        return fail(`Still running: ${busy.join(', ')}. Stopping the hub ends their current turn. Run "hub stop --force" to do it anyway.`);
      }
      await api.stopHub();
      return (await waitUntilGone(config)) ? say('The hub has stopped.') : fail('The hub is still stopping. It ends once its agents and commands have.');
    }
    default:
      return fail(`There is no command "${command}". Run "hub help" for the list.`, 2);
  }
}

async function openRoom(api: Api, started: boolean): Promise<number> {
  const folder = process.cwd();
  const known = findRoom(await api.rooms(), folder);
  const room = known ?? (await api.createRoom({ name: basename(folder) || folder, projectPath: folder }));
  const welcome = [
    `${room.name}  ${room.projectPath}`,
    ...(started ? ['The hub was started in the background. It goes on after you close this window; "hub stop" ends it.'] : []),
    ...(known ? [] : ['New room. /add shows the agents on this PC, /goal <text> starts work, /help lists everything.']),
  ];
  // Must be set before React loads. Its development version is slower and prints notices.
  process.env.NODE_ENV ??= 'production';
  const [{ createElement }, { render }, { App }, { connectRoom }] = await Promise.all([
    import('react'), import('ink'), import('./ui/App.ts'), import('../client/store.ts'),
  ]);
  const client = connectRoom(api, room.id);
  try {
    await render(createElement(App, { api, client, welcome: [welcome.join('\n')], openLink })).waitUntilExit();
  } finally {
    client.close();
  }
  return 0;
}

/** The room of this folder, or of the project it is in. */
function findRoom<T extends { projectPath: string }>(rooms: T[], folder: string): T | undefined {
  const isInside = ({ projectPath }: T) => {
    const path = relative(resolve(projectPath), folder);
    return path === '' || (!path.startsWith('..') && !isAbsolute(path));
  };
  return rooms.filter(isInside).sort((a, b) => b.projectPath.length - a.projectPath.length)[0];
}

function openLink(url: string): void {
  // Not through cmd, which would read the "&" in the address.
  // With its full path, because Windows looks for a bare name in the project folder first.
  spawn(systemProgram('rundll32.exe'), ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true, cwd: systemProgram('') }).on('error', () => {}).unref();
}

function say(text: string): number {
  console.log(text);
  return 0;
}

function fail(text: string, code = 1): number {
  console.error(text);
  return code;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
