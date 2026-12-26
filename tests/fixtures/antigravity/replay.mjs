// Stands in for the agy program. Each start plays the next run in plan.json, which lies beside this file,
// and adds what it received, with the private files it was given, to calls.jsonl.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const file = (name) => join(import.meta.dirname, name);
const args = process.argv.slice(2);
const calls = existsSync(file('calls.jsonl')) ? readFileSync(file('calls.jsonl'), 'utf8').trim().split('\n').length : 0;
const run = JSON.parse(readFileSync(file('plan.json'), 'utf8'))[calls];
const wanted = /^(temp|tmp|agy_.*|claude.*|anthropic.*|hub_.*|agent_hub.*)$/i;
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => wanted.test(name)));

const home = args.find((arg) => arg.startsWith('--gemini_dir='))?.slice('--gemini_dir='.length);
const files = {};
if (home) {
  for (const entry of readdirSync(home, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile()) files[path.slice(home.length + 1).replaceAll('\\', '/')] = readFileSync(path, 'utf8');
  }
}

let stdin = '';
for await (const chunk of process.stdin.setEncoding('utf8')) stdin += chunk;
appendFileSync(file('calls.jsonl'), `${JSON.stringify({ args, stdin, env, files, cwd: process.cwd(), pid: process.pid })}\n`);

if (!run) throw new Error('The plan has no more runs.');
// The real program saves the tools of each server it reached.
if (home && run.hub !== false) {
  const tool = join(home, 'antigravity-cli', 'mcp', 'hub', 'hub_get_room.json');
  mkdirSync(dirname(tool), { recursive: true });
  writeFileSync(tool, '{}');
}
for (const line of run.lines ?? []) console.log(line);
if (run.stderr) console.error(run.stderr);
process.exitCode = run.code ?? 0;
if (run.hold) setInterval(() => {}, 1000);
