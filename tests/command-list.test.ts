import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { render } from 'ink';
import { createElement, useState } from 'react';
import { expect, onTestFinished, test } from 'vitest';
import { suggest } from '../src/cli/suggest.ts';
import { Input } from '../src/cli/ui/Input.ts';
import type { RoomState } from '../src/client/store.ts';

const state = { agents: [{ name: 'bo', status: 'idle', roles: ['builder'] }], tasks: [], runs: [] } as unknown as RoomState;
const [UP, DOWN, ESC] = ['\x1b[A', '\x1b[B', '\x1b'];

function draw() {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true });
  let frame = '';
  stdout.setEncoding('utf8').on('data', (text: string) => { if (text.trim()) frame = stripVTControlCharacters(text); });
  const sent: string[] = [];
  let typed = '';
  function Box() {
    const [value, setValue] = useState('');
    const [closedFor, onClose] = useState<string | null>(null);
    typed = value;
    return createElement(Input, {
      value, closedFor, onClose, listRows: 4, leavesArrows: false, isActive: true, problem: null, columns: 80, suggest: (text) => suggest(text, state),
      onChange: setValue, onSubmit: (text) => { sent.push(text); setValue(''); },
    });
  }
  const app = render(createElement(Box), { stdin: stdin as never, stdout: stdout as never, debug: true, interactive: true, exitOnCtrlC: false } as object);
  onTestFinished(() => app.unmount());
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      stdin.write(key);
      await sleep(80);
    }
  };
  return { sent, press, shown: () => frame, typed: () => typed };
}

test('typing narrows the list, the arrows choose, and Enter fills in or runs', async () => {
  const { sent, press, shown, typed } = draw();
  await press('/');
  expect(shown()).toMatch(/> \/goal <text>\s+Set the goal and start/);
  expect(shown()).toMatch(/1 of \d\d/);
  await press(UP);
  expect(shown()).toContain('> /quit');
  await press(DOWN, 't', 'a');
  expect(shown()).toContain('1 of 2');
  await press(DOWN);
  expect(shown()).toMatch(/> \/tasks .*[\s\S]*Enter Run/);
  await press('\r');
  expect([sent, typed()]).toEqual([['/tasks'], '']);

  await press('/', 's', 't', 'o', '\r');
  expect(typed()).toBe('/stop ');
  expect(shown()).toContain('> bo');
  await press('\t', '\r');
  expect(sent.at(-1)).toBe('/stop bo ');
  // An optional choice isn't taken unless it was chosen.
  await press('/pause ', '\r');
  expect(sent.at(-1)).toBe('/pause ');
});

test('Esc closes the list until the text changes, and the history stays within reach', async () => {
  const { sent, press, shown, typed } = draw();
  await press('hello', '\r', '/go', ESC);
  expect(shown()).not.toContain('Set the goal');
  expect(typed()).toBe('/go');
  await press('\r');
  expect(sent).toEqual(['hello', '/go']);
  await press(UP);
  expect(shown()).not.toContain('Set the goal');
  await press(UP);
  expect(typed()).toBe('hello');
  await press(DOWN, 'a');
  expect(typed()).toBe('/goa');
  expect(shown()).toContain('Set the goal');
});

test('Ctrl+Backspace, Alt+Backspace and Ctrl+W delete a word, and Backspace one character', async () => {
  const { press, typed } = draw();
  // The terminal's report that its window was chosen or left is no text.
  await press('\x1b[I', 'fix the  login page ', '\x1b[O', '\x1b[I', '\b');
  expect(typed()).toBe('fix the  login ');
  await press('\x7f', '\x7f');
  expect(typed()).toBe('fix the  logi');
  await press('\x17', '\x1b\x7f');
  expect(typed()).toBe('fix ');
  await press('one two', '\x1b[D', '\b');
  expect(typed()).toBe('fix one o');
  await press('\x05', '\b', '\b', '\b', '\b');
  expect(typed()).toBe('');
  await press('a', '\x1b\r', 'b', '\b', '\b');
  expect(typed()).toBe('a');
});
