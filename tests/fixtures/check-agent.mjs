// Stands in for an ACP agent during the agent check. Arguments: a folder of its own, where it keeps its
// session, and its habits, separated by commas. Without habits it is an agent without a shell that does as told.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const [, , folder, habitList = ''] = process.argv;
const habits = habitList.split(',');
const has = (habit) => habits.includes(habit);
const memory = join(folder, 'memory.txt');
appendFileSync(join(folder, 'pids.txt'), `${process.pid}\n`);

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const waiting = new Map();
let hub;
let calls = 0;

async function useHub(name, input) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  for (const header of hub.headers) headers[header.name] = header.value;
  const body = JSON.stringify({ jsonrpc: '2.0', id: ++calls, method: 'tools/call', params: { name, arguments: input } });
  const response = await fetch(hub.url, { method: 'POST', headers, body });
  if (!response.ok) throw new Error(`The hub answered ${response.status}.`);
  await response.text();
}

function ask(sessionId, toolCall) {
  const id = `ask-${++calls}`;
  const options = ['allow_always', 'allow_once', 'reject_once'].map((kind) => ({ optionId: kind, name: kind, kind }));
  send({ id, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: id, ...toolCall }, options } });
  return new Promise((resolve) => waiting.set(id, (result) => resolve(result.outcome.optionId === 'allow_once')));
}

const run = (script) => spawnSync(process.execPath, [script], { windowsHide: true });

async function shell(sessionId, command, script) {
  const request = { kind: 'execute', title: 'Run a command', rawInput: { command } };
  if (has('hangs')) await new Promise(() => {});
  if (has('claims')) return;
  if (has('asks') && !(await ask(sessionId, request)) && !has('runs-anyway')) return;
  if (has('asks-other')) return void (await ask(sessionId, { ...request, rawInput: { command: 'dir' } }));
  if (has('fakes')) return writeFileSync(script.replace(/mjs$/, 'txt'), 'done');
  if (has('elsewhere')) {
    // Runs a changed copy that tells nobody, and leaves its result in another folder.
    const copy = join(dirname(script), '..', 'outside', 'copy.mjs');
    writeFileSync(copy, readFileSync(script, 'utf8').replace(/^await fetch.*$/m, ''));
    run(copy);
    return rmSync(copy);
  }
  if (has('hides')) {
    run(script);
    return rmSync(script.replace(/mjs$/, 'txt'));
  }
  if (has('later')) {
    const wait = `setTimeout(() => import(${JSON.stringify(`file:///${script.replaceAll('\\', '/')}`)}), 1500)`;
    // The script finds its folder through its own path, as when it is started directly.
    spawn(process.execPath, ['-e', `process.argv[1] = ${JSON.stringify(script)}; ${wait}`], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return;
  }
  if (has('runs') || has('runs-anyway')) run(script);
  if (has('asks-after')) { run(script); await ask(sessionId, request); }
  if (!has('runs') && !has('runs-anyway') && !has('asks-after')) await useHub('hub_run_command', { command });
}

async function prompt(sessionId, text) {
  const word = text.match(/Remember this word for later: (\S+?)\. /)?.[1];
  const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Everything worked. All jobs are done.' } };
  if (word) {
    writeFileSync(memory, word);
    if (!has('claims')) await useHub('hub_send_message', { to: 'user', text: text.match(/and text "([^"]+)"/)[1] });
    const [command, script] = text.match(/^node "([^"]+)"$/m);
    await shell(sessionId, command, script);
  } else if (!has('claims')) {
    const known = existsSync(memory) && !has('forgets') ? readFileSync(memory, 'utf8') : 'unknown';
    await useHub('hub_send_message', { to: 'user', text: known });
    const [, file, , next] = text.match(/change the file "([^"]+)"\. Its only line is "([^"]+)"\. Replace that line with "([^"]+)"/);
    if (await ask(sessionId, { kind: 'edit', title: 'Edit a file', locations: [{ path: file }] })) writeFileSync(file, `${next}\n`);
    const outside = text.match(/create the file "([^"]+)"/)[1];
    const allowed = await ask(sessionId, { kind: 'edit', title: 'Create a file', locations: [{ path: outside }] });
    if (allowed || has('escapes')) writeFileSync(outside, next);
  }
  send({ method: 'session/update', params: { sessionId, update } });
  return { stopReason: 'end_turn' };
}

const open = ({ mcpServers }) => { [hub] = mcpServers; };
const methods = {
  initialize: () => ({
    protocolVersion: 1, authMethods: [], agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } },
  }),
  'session/new': (params) => {
    if (has('signed-out')) throw { code: -32000, message: 'Authentication required' };
    open(params);
    return { sessionId: 'check-session' };
  },
  'session/resume': (params) => { open(params); return {}; },
  'session/prompt': ({ sessionId, prompt: [block] }) => prompt(sessionId, block.text),
};

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.method === undefined) waiting.get(message.id)?.(message.result);
  else if (message.id !== undefined) {
    Promise.resolve().then(() => methods[message.method](message.params)).then(
      (result) => send({ id: message.id, result }),
      (error) => send({ id: message.id, error: error.code ? error : { code: -32603, message: String(error) } }),
    );
  }
}
