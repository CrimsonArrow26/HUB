// Stands in for the claude program. Each start plays the next run in plan.json, which lies beside this file,
// and adds what it received to calls.jsonl.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const file = (name) => join(import.meta.dirname, name);
const calls = existsSync(file('calls.jsonl')) ? readFileSync(file('calls.jsonl'), 'utf8').trim().split('\n').length : 0;
const run = JSON.parse(readFileSync(file('plan.json'), 'utf8'))[calls];
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(claude|anthropic|hub_|agent_hub)/i.test(name)));

let stdin = '';
for await (const chunk of process.stdin.setEncoding('utf8')) stdin += chunk;
appendFileSync(file('calls.jsonl'), `${JSON.stringify({ args: process.argv.slice(2), stdin, env, cwd: process.cwd(), pid: process.pid })}\n`);

if (!run) throw new Error('The plan has no more runs.');
for (const line of run.lines ?? []) console.log(line);
if (run.stderr) console.error(run.stderr);
process.exitCode = run.code ?? 0;
if (run.hold) setInterval(() => {}, 1000);
