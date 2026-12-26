import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { expect, onTestFinished, test } from 'vitest';
import { runAgentCommand } from '../src/cli/agent.ts';
import { connectMcp, readSession } from '../src/cli/connection.ts';
import { runBridge } from '../src/cli/mcp-bridge.ts';
import { createApi } from '../src/client/api.ts';
import { createAuth } from '../src/server/auth.ts';
import { createJoins } from '../src/server/join.ts';
import { AWAY, JOINED_AWAKE_MS } from '../src/server/rooms.ts';
import { roles } from '../src/shared/types.ts';
import { addAgent, addRoom, tempDb, tempDir, testServer } from './helpers.ts';

async function setup() {
  const server = await testServer();
  const owner = createApi({ url: server.url, token: server.auth.uiToken() });
  const { agent, join: steps } = await owner.addAgent(server.room, { name: 'ivy', platform: 'other', roles: [...roles], mode: 'joined', level: 'strong' });
  /** One `hub agent` command, as the session would run it. */
  async function run(args: string[], { input = '', sessionFile = steps!.sessionFile } = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runAgentCommand([...args, '--session', sessionFile], { out: (text) => out.push(text), err: (text) => err.push(text), readInput: () => input }, {});
    return { code, out: out.join('\n'), err: err.join('\n') };
  }
  return { ...server, owner, agent, steps: steps!, run };
}

test('a joined agent is away until it calls, gets work then, and is away again after two silent minutes', async () => {
  const { owner, room, rooms, tasks, agent, run, ctx } = await setup();
  const { task } = await owner.addTask(room, { title: 'Label', detail: 'Add it' });
  expect(rooms.agent(agent.id)).toMatchObject({ status: 'away', statusReason: AWAY });
  expect(tasks.get(task.id).assignedTo).toBeNull();

  expect((await run(['room'])).code).toBe(0);
  expect(rooms.agent(agent.id)).toMatchObject({ status: 'idle', statusReason: null });
  expect(tasks.get(task.id).assignedTo).toBe(agent.id);

  ctx.clock.now += JOINED_AWAKE_MS - 1;
  expect(rooms.markAway()).toEqual([]);
  ctx.clock.now += 1;
  expect(rooms.markAway()).toEqual([room]);
  expect(rooms.agent(agent.id).status).toBe('away');
});

test('commands do the same work as the tools, and keep quotes and line breaks', async () => {
  const { owner, room, tasks, run } = await setup();
  await run(['room']);
  const { task } = await owner.addTask(room, { title: 'Label', detail: 'Add it' });
  const { lease } = JSON.parse((await run(['claim', task.id, '--json'])).out);
  const plan = 'Use "double" and \'single\' quotes.\n$signs & %PERCENT% stay.\n';
  expect(await run(['plan', task.id, '--lease', String(lease), '--size', 'light', '--file', '-'], { input: plan })).toMatchObject({ code: 0 });
  expect(tasks.get(task.id)).toMatchObject({ status: 'ready', size: 'light', plan });
});

test('a mistyped or refused command says why, with an exit code', async () => {
  const { run } = await setup();
  const cases: [string[], number, RegExp][] = [
    [['bogus'], 2, /no command "bogus"/],
    [['room', '--nope'], 2, /nope/],
    [['claim', 'no-such-task'], 1, /Usage: hub agent claim <task>/],
    [['plan', 'x', '--file', 'C:\\no\\such\\file'], 1, /no such file|ENOENT/i],
  ];
  for (const [args, code, message] of cases) {
    const result = await run(args);
    expect(result.code, args.join(' ')).toBe(code);
    expect(result.err, args.join(' ')).toMatch(message);
  }
  expect((await run(['help'])).out).not.toMatch(/hub_[a-z]+_/);
});

test('connecting again or disconnecting ends the earlier session', async () => {
  const { owner, agent, steps, run, rooms } = await setup();
  const first = readSession(steps.sessionFile);
  const kept = join(tempDir(), 'copy.json');
  writeFileSync(kept, JSON.stringify(first));
  await owner.connectAgent(agent.id);
  expect(await run(['room'], { sessionFile: kept })).toMatchObject({ code: 1, err: expect.stringContaining('no longer connected') });
  expect((await run(['room'])).code).toBe(0);

  const second = readSession(steps.sessionFile);
  await owner.disconnectAgent(agent.id);
  expect(existsSync(steps.sessionFile)).toBe(false);
  expect(rooms.agent(agent.id).status).toBe('stopped');
  await expect(connectMcp(second)).rejects.toThrow();
  expect(await run(['room'])).toMatchObject({ code: 1, err: expect.stringContaining('session') });
});

test('a session file can only point at a hub on this PC', () => {
  const file = join(tempDir(), 'session.json');
  for (const url of ['http://example.com:4777', 'https://127.0.0.1:4777', 'http://127.0.0.1:4777@evil.example', 'http://127.0.0.1.evil.example:1', undefined]) {
    writeFileSync(file, JSON.stringify({ url, token: 'x' }));
    expect(() => readSession(file), String(url)).toThrow('hub on this PC');
  }
});

test('the setup commands reach a program unchanged through PowerShell, also from odd folders', () => {
  const dataDir = join(tempDir(), "it's a $HOME `odd` folder");
  const db = tempDb();
  addRoom(db, 'shop');
  addAgent(db, 'ivy', 'shop');
  const joins = createJoins({ dataDir, hubUrl: () => 'http://127.0.0.1:1', auth: createAuth(db, tempDir()) });
  const { commandLine, sessionFile, addCommands, settings, program } = joins.connect('ivy');
  // Prints its arguments in place of the real program.
  const echo = join(tempDir(), 'echo.mjs');
  writeFileSync(echo, 'console.log(JSON.stringify(process.argv.slice(2)))');
  const through = (line: string) => JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command', line], { encoding: 'utf8', windowsHide: true }));
  const node = `& '${process.execPath}' '${echo}'`;
  expect(through(commandLine.replace(/^& \S.*?main\.ts'?/, node))).toEqual(['agent', '--session', sessionFile]);
  for (const { command } of addCommands) {
    expect(through(command.replace(/^\w+/, node))).toEqual(['mcp', 'add', 'agent-hub', '--', program.command, ...program.args]);
  }
  expect(JSON.parse(settings).mcpServers['agent-hub']).toEqual(program);
  expect([commandLine, settings].join()).not.toContain(JSON.parse(readFileSync(sessionFile, 'utf8')).token);
});

test('the local MCP server offers the same tools as the hub, and copes with a hub that is off', async () => {
  const { app, steps } = await setup();
  const session = readSession(steps.sessionFile);
  async function open(to: typeof session) {
    const [near, far] = InMemoryTransport.createLinkedPair();
    const done = runBridge(to, far);
    const client = new Client({ name: 'app', version: '1' });
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {});
    await client.connect(near);
    onTestFinished(async () => {
      await client.close();
      await done;
    });
    return client;
  }
  const direct = await connectMcp(session);
  const bridge = await open(session);
  expect((await bridge.listTools()).tools).toEqual((await direct.listTools()).tools);
  expect(await bridge.callTool({ name: 'hub_get_room', arguments: {} })).toEqual(await direct.callTool({ name: 'hub_get_room', arguments: {} }));
  await direct.close();

  await app.close();
  const late = await open(session);
  expect((await late.listTools()).tools.map(({ name }) => name)).toEqual(['hub_get_room']);
  expect(await late.callTool({ name: 'hub_get_room', arguments: {} })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("isn't running") }] });
});

test('a sign-in link works once, for two minutes', async () => {
  const { url, api, auth, ctx } = await testServer();
  const signIn = async (code: string) => {
    const response = await fetch(`${url}/api/sign-in`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
    return { status: response.status, body: (await response.json()) as any };
  };
  const newCode = async () => (await api('POST', '/api/sign-in-link')).body.path.split('=')[1];
  const code = await newCode();
  expect(code).toMatch(/^[\w-]{32}$/);
  expect(await signIn(code)).toEqual({ status: 200, body: { token: auth.uiToken() } });
  expect((await signIn(code)).status).toBe(403);
  const old = await newCode();
  ctx.clock.now += 2 * 60_000 + 1;
  expect((await signIn(old)).status).toBe(403);
  expect((await signIn('guess')).status).toBe(403);
  expect((await fetch(`${url}/api/sign-in-link`, { method: 'POST' })).status).toBe(401);
});

test('the web page needs no token, may not load anything from elsewhere, and opens nothing else', async () => {
  const { url } = await testServer();
  const page = await fetch(url);
  expect(page.status).toBe(200);
  expect(page.headers.get('content-type')).toContain('text/html');
  const policy = page.headers.get('content-security-policy')!;
  expect(policy).toContain("default-src 'none'");
  expect(policy).toContain("script-src 'self'");
  expect(policy).toContain("frame-ancestors 'none'");
  for (const path of ['/index.html/../../package.json', '/..%2f..%2fpackage.json', '/assets/..%5c..%5c..%5cpackage.json', '/api/status', '/ui-token']) {
    expect((await fetch(url + path)).status, path).toBe(401);
  }
  expect((await fetch(url, { method: 'POST' })).status).toBe(401);
});
