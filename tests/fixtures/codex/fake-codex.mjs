// Stands in for codex.exe. Tests start a copy of node.exe under that name, and NODE_OPTIONS loads this
// file into it before Node looks at the arguments. FAKE_CODEX names a folder holding script.json, with
// what each run does; each run adds what it was given to calls.jsonl.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';

const folder = process.env.FAKE_CODEX;
const calls = join(folder, 'calls.jsonl');
const number = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').length : 0;
const run = JSON.parse(readFileSync(join(folder, 'script.json'), 'utf8'))[number] ?? {};
const fixture = (name) => readFileSync(join(import.meta.dirname, name), 'utf8').replaceAll('\r\n', '\n');

// Node turns its first argument into a full path.
const args = [basename(process.argv[1]), ...process.argv.slice(2)];
const { HUB_TOKEN: token, RUST_LOG: rustLog } = process.env;
const log = (more) => appendFileSync(calls, `${JSON.stringify({ args, token, rustLog, cwd: process.cwd(), ...more })}\n`);

if (args[0] === 'app-server') {
  log({});
  const answers = run.answers ? fixture(run.answers).trim().split('\n').map((line) => JSON.parse(line)) : [];
  const asked = [];
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    asked.push({ method, params });
    if (id === undefined) continue;
    console.log(JSON.stringify({ method: 'some/notification', params: {} }));
    console.log(JSON.stringify(answers.find((answer) => answer.id === id) ?? { id, error: { code: -32600, message: 'refused' } }));
  }
  appendFileSync(join(folder, 'asked.json'), JSON.stringify(asked));
  process.exit(0);
}

let stdin = '';
for await (const chunk of process.stdin.setEncoding('utf8')) stdin += chunk;
log({ stdin });
const write = (stream, text) => new Promise((done) => stream.write(text, done));
if (run.stdout) {
  const cwd = JSON.stringify(process.cwd()).slice(1, -1);
  await write(process.stdout, fixture(run.stdout).replaceAll('C:\\\\project', cwd));
}
for (const line of run.lines ?? []) await write(process.stdout, `${line}\n`);
if (run.stderr) await write(process.stderr, fixture(run.stderr));
if (run.stderrText) await write(process.stderr, run.stderrText);
if (run.hang) await new Promise((done) => setTimeout(done, 30_000));
process.exit(run.code ?? 0);
