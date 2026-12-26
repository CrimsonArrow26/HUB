import stringWidth from 'string-width';
import { expect, test } from 'vitest';
import { runInput } from '../src/cli/commands.ts';
import { suggest } from '../src/cli/suggest.ts';
import { layOut } from '../src/cli/ui/Rich.ts';
import type { Api } from '../src/client/api.ts';
import { flatText, parseRich, type Block } from '../src/client/rich.ts';
import type { RoomState } from '../src/client/store.ts';

const rows = (blocks: Block[], width: number) => layOut(blocks, width).map((line) => line.map(({ text }) => text).join(''));
const report = `# Result

The cart **works** with \`price.js\`:

- first point that is long enough to need a second row
  - inner
- [x] done

3. three
4. four

| File | Change |
|---|---|
| src/cart.js | Adds the code field and shows the lower price |
| 価格.js | 新しい |

> quoted

\`\`\`diff
+added
-removed
\`\`\`
`;

test('an agent\'s Markdown becomes headings, lists, a table and code in the terminal', () => {
  expect(rows(parseRich(report), 44)).toEqual([
    'Result', 'The cart works with price.js:', '',
    '• first point that is long enough to need a', '  second row', '  • inner', '• [x] done', '', '3. three', '4. four', '',
    '┌─────────────┬────────────────────────────┐', '│ File        │ Change                     │', '├─────────────┼────────────────────────────┤',
    '│ src/cart.js │ Adds the code field and    │', '│             │ shows the lower price      │', '├─────────────┼────────────────────────────┤',
    '│ 価格.js     │ 新しい                     │', '└─────────────┴────────────────────────────┘', '', '│ quoted', '', '  +added', '  -removed',
  ]);
  const tones = layOut(parseRich(report), 44).flat();
  expect(tones.find(({ text }) => text.includes('+added'))!.tone).toBe('good');
  expect(tones.find(({ text }) => text.includes('-removed'))!.tone).toBe('bad');
  expect(tones.find(({ text }) => text === 'works')!.bold).toBe(true);
});

test('no row is wider than the window, whatever its size', () => {
  const long = `${report}\n${'x'.repeat(300)} ${'語'.repeat(90)}\n\n| a | b | c | d |\n|-|-|-|-|\n| ${'word '.repeat(30)}| 2 | ${'y'.repeat(90)} | 4 |`;
  for (const width of [12, 20, 33, 60, 100, 200]) {
    for (const row of rows(parseRich(long), width)) expect(stringWidth(row), `${width}: ${row}`).toBeLessThanOrEqual(width);
  }
  // Too narrow for columns, so each cell stands after its heading.
  expect(rows(parseRich('| Name | Size | Kind |\n|-|-|-|\n| wide-file-name | 12 kilobytes | document |'), 24).join('\n')).toContain('Kind: document');
});

test('nothing an agent writes is hidden or acts on the terminal', () => {
  for (const [text, shown] of [
    ['[safe](http://evil.example "note")', 'safe (http://evil.example "note")'], ['![pic](http://x.example/a.png)', 'pic (http://x.example/a.png)'], ['<!-- hidden --> <b>x</b>', '<!-- hidden --> <b>x</b>'],
    ['[ref]: http://x.example', '[ref]: http://x.example'], ['http://x.example', 'http://x.example'], ['a < b && c &lt; \\*d\\*', 'a < b && c &lt; *d*'], ['red \x1b[31m\x1b[2Jtext', 'red text'],
  ] as const) expect(flatText(parseRich(text)), text).toBe(shown);
  // A cell past the last heading.
  expect(flatText(parseRich('| a |\n|---|\n| 1 | lost |'))).toContain('lost');
  expect(flatText(parseRich(`${'>'.repeat(5000)} deep`))).toContain('deep');
});

test('words meant for PowerShell are not sent to the room', async () => {
  const sent: string[] = [];
  const context = { api: { send: async (_room: string, _to: string, text: string) => (sent.push(text), { answering: [] }) } as unknown as Api, state: { room: { id: 'r' }, agents: [] } as unknown as RoomState, now: 0, openLink() {} };
  expect(await runInput('exit', context)).toEqual({ quit: true });
  await expect(runInput('hub stop', context)).rejects.toThrow('/quit first');
  await runInput('hub stop is slow', context);
  expect(sent).toEqual(['hub stop is slow']);
});

test('a running command is found by its id or by a word of it', async () => {
  const run = (id: string, command: string, status: string) => ({ id, command, status, agentId: 'bo', exitCode: 0, createdAt: 1 });
  const state = { agents: [{ id: 'bo', name: 'bo' }], tasks: [], runs: [run('aaaaaa11', 'npm run dev', 'running'), run('bbbbbb22', 'npm test', 'exited')] } as unknown as RoomState;
  const labels = (typed: string) => suggest(typed, state).options.map(({ label }) => label);
  expect(labels('/end ')).toEqual(['aaaaaa']);
  expect(labels('/end DEV')).toEqual(['aaaaaa']);
  expect(labels('/end test')).toEqual([]);
  expect(labels('/run test')).toEqual(['bbbbbb']);

  const stopped: string[] = [];
  const context = { api: { stopRun: async (id: string) => void stopped.push(id) } as unknown as Api, state, now: 0, openLink() {} };
  const list = rows((await runInput('/runs', context)).blocks!, 80).join('\n');
  expect(list).toMatch(/aaaaaa │ npm run dev │ Running/);
  expect(list).toContain('/end <id>');
  expect((await runInput('/end aaaaaa', context)).lines).toEqual(['Stopping npm run dev.']);
  expect(stopped).toEqual(['aaaaaa11']);
  await expect(runInput('/end', { ...context, state: { ...state, runs: [] } })).rejects.toThrow('No command is running.');
});
