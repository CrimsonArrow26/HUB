// Stands in for an ACP agent. It writes the protocol by hand, so the tests don't check the SDK against itself.
// scenario.json beside the project's `log.jsonl` says what it offers, and each prompt says what to do, one JSON
// step per line after any other text. Everything it receives goes to the log.
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const folder = process.argv[2];
const scenario = JSON.parse(readFileSync(`${folder}/scenario.json`, 'utf8'));
const log = (entry) => appendFileSync(`${folder}/log.jsonl`, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const update = (sessionId, content) => send({ method: 'session/update', params: { sessionId, update: content } });
const text = (value, extra) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value }, ...extra });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

log({ start: process.argv.slice(3), env: { HUB_TOKEN: process.env.HUB_TOKEN, FROM_DEFINITION: process.env.FROM_DEFINITION } });
if (scenario.stderr) process.stderr.write(scenario.stderr);
if (scenario.junk) for (let i = 0; i < scenario.junk; i++) process.stdout.write(`log line ${i}\n`);
if (scenario.child) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore', windowsHide: true });
  log({ child: child.pid });
}

let sessions = 0;
let asked = 0;
const waiting = new Map();
let options = scenario.options;
let onCancel = () => {};

const choice = (id, category, values, currentValue = values[0]) => ({
  id, category, name: id, type: 'select', currentValue, options: values.map((value) => ({ value, name: value })),
});
if (options === 'default') {
  options = [choice('m', 'model', ['small', 'big']), choice('t', 'thought_level', ['low'])];
  // Grouped, as agents with many providers send them.
  options[0].options = [{ group: 'g', name: 'g', options: options[0].options }];
}

function request(method, params) {
  const id = `agent-${++asked}`;
  send({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

async function prompt(sessionId, input) {
  const cancelled = new Promise((resolve) => (onCancel = () => resolve('cancelled')));
  const steps = input.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
  let stopReason = 'end_turn';
  for (const step of steps) {
    if (step.say) update(sessionId, text(step.say, step.id && { messageId: step.id }));
    if (step.update) update(step.session ?? sessionId, step.update);
    if (step.quota) send({ method: 'quota/status_update', params: step.quota });
    if (step.raw) process.stdout.write(`${step.raw}\n`);
    if (step.wait) await pause(step.wait);
    if (step.exit !== undefined) { process.stderr.write(step.stderr ?? ''); process.exitCode = step.exit; process.stdin.destroy(); return new Promise(() => {}); }
    if (step.hang) return new Promise(() => {});
    if (step.untilCancelled) stopReason = await cancelled;
    if (step.fail) throw step.fail;
    if (step.ask) {
      const call = request(step.ask, { sessionId: step.session ?? sessionId, ...step.params });
      const answer = call.then((result) => log({ answer: result, to: step.ask, note: step.note }));
      if (!step.background) await answer;
    }
    if (step.stop) stopReason = step.stop;
  }
  if (scenario.askLater) setTimeout(async () => {
    for (const { ask, params } of scenario.askLater) log({ late: await request(ask, { sessionId, ...params }) });
  }, 30);
  return { stopReason };
}

const lost = (sessionId) => ({ code: -32002, message: 'Resource not found', data: { sessionId } });
const methods = {
  initialize: () => ({
    protocolVersion: scenario.version ?? 1,
    agentCapabilities: scenario.capabilities ?? { mcpCapabilities: { http: true } },
    authMethods: scenario.authMethods ?? [],
  }),
  'session/new': () => {
    if (scenario.signedOut) throw { code: -32000, message: 'Authentication required' };
    return { sessionId: `s-${process.pid}-${++sessions}`, configOptions: options };
  },
  'session/resume': ({ sessionId }) => {
    if (scenario.forgets) throw lost(sessionId);
    return { configOptions: options };
  },
  'session/load': ({ sessionId }) => {
    update(sessionId, { ...text('old question'), sessionUpdate: 'user_message_chunk' });
    update(sessionId, text('old answer'));
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'old', title: 'old tool' });
    return {};
  },
  'session/set_config_option': ({ configId, value }) => {
    options = options.map((option) => (option.id === configId ? { ...option, currentValue: value } : option));
    // The bigger model has more levels, so the hub must look again after changing it.
    if (value === 'big') options = options.map((option) => (option.id === 't' ? choice('t', 'thought_level', ['low', 'high']) : option));
    return { configOptions: options };
  },
  'quota/status': () => scenario.quota,
  'session/prompt': ({ sessionId, prompt: blocks }) => prompt(sessionId, blocks[0].text),
};

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.method === undefined) {
    waiting.get(message.id)?.(message.error ? { error: message.error } : message.result);
    continue;
  }
  log({ method: message.method, params: message.params });
  if (message.method === 'session/cancel') onCancel();
  if (message.id === undefined || message.method === scenario.silent) continue;
  Promise.resolve().then(() => methods[message.method](message.params)).then(
    (result) => send({ id: message.id, result }),
    (error) => send({ id: message.id, error: error.code ? error : { code: -32603, message: String(error) } }),
  );
}
