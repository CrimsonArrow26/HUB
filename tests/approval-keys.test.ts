import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { render } from 'ink';
import { createElement } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { runInput } from '../src/cli/commands.ts';
import { Approval, approvalParts, SETTLE_MS } from '../src/cli/ui/Approval.ts';
import type { Api } from '../src/client/api.ts';
import type { RoomState } from '../src/client/store.ts';
import type { Approval as Request, HookChange } from '../src/shared/types.ts';

const request = (command: string) => ({ id: command, command, cwd: 'C:\\shop', shell: 'cmd', reason: 'Not on the list.', note: null, title: null }) as unknown as Request;

/** The approval as the terminal interface draws it, with keys typed into it. */
function draw(asked: string | HookChange) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true });
  const frames: string[] = [];
  stdout.setEncoding('utf8').on('data', (text) => frames.push(text));
  const answers: string[] = [];
  const app = render(createElement(Approval, {
    request: typeof asked === 'string' ? request(asked) : asked, name: 'bo', more: 0, hasText: false, columns: 80, rows: 24, onAnswer: (answer) => void answers.push(answer),
  }), { stdin: stdin as never, stdout: stdout as never, debug: true, interactive: true, exitOnCtrlC: false } as object);
  onTestFinished(() => app.unmount());
  const press = async (key: string) => {
    await sleep(SETTLE_MS + 100);
    stdin.write(key);
    await sleep(100);
  };
  return { answers, press, shown: () => frames.join('').slice(-4000) };
}

test('keys held with Ctrl or Alt approve nothing, plain ones do', async () => {
  const { answers, press } = draw('npm install');
  for (const key of ['\x01', '\x19', '\x1by', '\x1ba']) await press(key);
  expect(answers).toEqual([]);
  await press('y');
  expect(answers).toEqual(['yes']);
});

test('a command taller than the screen can be allowed only after its last part', async () => {
  const command = `del /q important.txt & rem${' '.repeat(2400)}npm test`;
  const parts = approvalParts(request(command), 80, 24);
  expect(parts[0]![0]!.text).toContain('del /q important.txt');
  expect(Math.max(...parts.map((part) => part.length))).toBeLessThanOrEqual(8);
  expect(parts.flat().map(({ text }) => text).join('')).toContain(command);

  const { answers, press, shown } = draw(command);
  await press('y');
  await press('a');
  expect(answers).toEqual([]);
  expect(shown()).toContain(`Part 1 of ${parts.length}`);
  for (let i = 1; i < parts.length; i++) await press('m');
  expect(shown()).toContain(`Part ${parts.length} of ${parts.length}`);
  await press('y');
  expect(answers).toEqual(['yes']);
});

test('a hook change shows its exact text, and only one shown in full can be kept', async () => {
  const change = (problem: string | null) => ({ id: 'h', files: [{ path: '.claude/settings.json', kind: 'added', text: '@@ -0,0 +1 @@\n+calc\u200b.exe' }], problem }) as unknown as HookChange;
  const whole = draw(change(null));
  await whole.press('a');
  await whole.press('y');
  expect(whole.shown()).toContain('+calc\\u{200b}.exe');
  expect(whole.shown()).toContain('y Keep change');
  const hidden = draw(change('Not a text file.'));
  await hidden.press('y');
  expect(hidden.shown()).not.toContain('Keep change');
  await hidden.press('n');
  expect([whole.answers, hidden.answers]).toEqual([['yes'], ['no']]);
});

test('what a product does with your code is said before it is added', async () => {
  const addAgent = vi.fn(async () => ({}));
  const confirmProduct = vi.fn();
  const control = { labelText: 'Hub-controlled', meaning: '', reason: '', needsConfirmation: false, check: {}, seen: 'x' };
  const product = { id: 'free', name: 'Free', isStarted: true, isInstalled: true, models: [], notice: 'It may keep your code.', control };
  const api = { products: async () => ({ products: [product], problems: [] }), addAgent, confirmProduct } as unknown as Api;
  const state = { room: { id: 'r' }, agents: [], tasks: [] } as unknown as RoomState;
  const result = await runInput('/add free', { api, state, now: 0, openLink() {} });
  expect(result.lines).toEqual(['It may keep your code.']);
  expect(addAgent).not.toHaveBeenCalled();
  await result.ask!.yes();
  expect(addAgent).toHaveBeenCalledOnce();
  expect(confirmProduct).not.toHaveBeenCalled();
});
