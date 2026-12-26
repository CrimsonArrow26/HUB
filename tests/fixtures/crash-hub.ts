import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fakeAdapter } from '../../src/server/adapters/fake.ts';
import { openProcess } from '../../src/server/adapters/process.ts';
import { startHub } from '../../src/server/main.ts';

/**
 * A real hub in its own process, for tests that kill it. Its agents have no model, but each turn runs a
 * real program that would go on for a minute, and everything they see and do is written to a trace.
 */
const [dataDir, tracePath] = process.argv.slice(2) as [string, string];
const trace = (entry: object) => appendFileSync(tracePath, `${JSON.stringify(entry)}\n`);

const agent = fakeAdapter(async (input) => {
  const program = await openProcess({ file: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], cwd: input.cwd, env: process.env, onLine() {} });
  trace({ what: 'turn', pid: program.pid, prompt: input.prompt });
  const client = new Client({ name: 'fake', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${input.hubUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${input.token}` } },
    }));
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
      const { text } = (result.content as Array<{ text: string }>)[0]!;
      if (result.isError) throw new Error(`${name}: ${text}`);
      return JSON.parse(text);
    };
    const { yourTask: task } = await call('hub_get_room');
    if (!task) return {};
    const { id: taskId, lease, status, title } = task;
    trace({ what: 'work', taskId, lease, status });
    await sleep(100);
    if (status === 'planning') await call('hub_submit_plan', { taskId, lease, plan: 'Write the file', size: 'standard' });
    if (status === 'in_progress') {
      writeFileSync(join(input.cwd, `${title}.txt`), `${title}\n`);
      const mark = randomUUID();
      trace({ what: 'command', mark });
      const run = await call('hub_run_command', { command: `node mark.js ${mark}` });
      if (run.status !== 'exited') throw new Error(`The command ended as ${run.status}.`);
      await call('hub_submit_work', { taskId, lease, summary: `Add ${title}` });
      trace({ what: 'submitted', taskId });
    }
    if (status === 'review' || status === 'testing') await call('hub_finish_check', { taskId, lease, verdict: 'pass', notes: 'Good' });
    return {};
  } finally {
    await client.close();
    await program.stop();
  }
});

const hub = await startHub({ port: 0, dataDir }, { adapters: new Map([['fake', agent]]) });
trace({ what: 'hub', url: hub.url, key: readFileSync(join(dataDir, 'ui-token'), 'utf8').trim() });
