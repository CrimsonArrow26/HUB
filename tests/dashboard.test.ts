import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { render } from 'ink';
import { createElement, useState } from 'react';
import { expect, onTestFinished, test } from 'vitest';
import { Dashboard, type Detail } from '../src/cli/ui/Dashboard.ts';
import type { FeedItem } from '../src/cli/ui/feed.ts';
import type { RoomState } from '../src/client/store.ts';

const NOW = 1_800_000_000_000;
const [UP, DOWN, RIGHT, LEFT, ESC] = ['\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D', '\x1b'];
const task = (id: string, title: string, status: string, more = {}) => ({ id, title, status, detail: `Details of ${title}`, plan: null, size: 'light', sendBacks: 0, holderId: null, assignedTo: null, assignReason: null, ...more });
const agent = (id: string, status = 'idle') => ({ id, name: id, status, statusReason: null, platform: id, roles: ['builder'], model: null, level: 'strong' });

const room = {
  room: { name: 'Shop', goal: 'Add a discount code\nto the cart, with tests' },
  agents: [agent('claude', 'working'), agent('codex'), agent('gone', 'stopped')],
  tasks: [
    task('t1', 'Write the \x1b[31mreadme', 'open'), task('t2', 'Check the code field', 'in_progress', { holderId: 'claude', plan: `The plan ${'long '.repeat(400)}end` }),
    task('t3', 'Add price.js', 'done'), task('t4', 'Old idea', 'cancelled'),
  ],
  runs: [
    { id: 'r1', agentId: 'codex', command: 'npm test', status: 'exited', exitCode: 0, createdAt: 1 }, { id: 'r2', agentId: 'claude', command: 'npm run dev', status: 'running', exitCode: null, createdAt: 0 },
  ],
  usage: [{ agentId: 'claude', limits: [{ label: '5 hours', usedPercent: 85, resetsAt: null, reportedAt: NOW }] }],
  folder: { isOpen: true, holder: { turn: 1, agentId: 'claude', taskId: 't2' }, waiting: [] }, output: [], workingSince: {}, approvals: [], hookChanges: [],
} as unknown as RoomState;
const items = [{ key: '1', at: NOW, who: 'claude', text: 'Started\nthe task', quiet: false }] as unknown as FeedItem[];

function draw(columns: number, rows: number, state = room) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns, rows: rows + 9, isTTY: true });
  let raw = '';
  stdout.setEncoding('utf8').on('data', (text: string) => { if (text.trim()) raw = text; });
  const opened: string[] = [];
  function Whole() {
    const [detail, onDetail] = useState<Detail | null>(null);
    return createElement(Dashboard, {
      state, items, columns, rows, now: NOW, isActive: true, detail, onDetail, onRun: (id) => opened.push(id), onBack: () => opened.push('back'),
    });
  }
  const app = render(createElement(Whole), { stdin: stdin as never, stdout: stdout as never, debug: true, interactive: true, exitOnCtrlC: false } as object);
  onTestFinished(() => app.unmount());
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      stdin.write(key);
      await sleep(80);
    }
  };
  const shown = () => stripVTControlCharacters(raw);
  return { press, shown, opened, raw: () => raw };
}
/** The panels never take more room than they were given, or the terminal would clear its history. */
const size = (text: string) => {
  const lines = text.replace(/\n$/, '').split('\n');
  return { rows: lines.length, columns: Math.max(...lines.map((line) => [...line].length)) };
};

test('a wide window shows tasks by stage, agents with limits, commands and activity', async () => {
  const { press, shown, raw, opened } = draw(120, 24);
  await sleep(100);
  for (const text of [
    'Add a discount code to the cart, with tests', '1 of 3 done', 'Plan 1', 'Build 1', 'Review 0', 'Done 2', 'Agents 2', 'claude  Working, has the folder', '85% of 5 hours', 'Limits not reported',
    'Commands 2', 'npm run dev', 'Exited with code 0, codex', 'claude: Started the task',
  ]) expect(shown()).toContain(text);
  expect(raw()).not.toContain('\x1b[31mreadme');
  expect(shown()).not.toContain('gone');
  expect(size(shown())).toEqual({ rows: 24, columns: 120 });

  // Right goes on to the next stage. Enter opens the task, whose long plan can be scrolled to its end.
  await press(RIGHT, '\r');
  expect(shown()).toContain('Building, claude');
  expect(shown()).not.toContain('end');
  await press('\x1b[6~', '\x1b[6~', '\x1b[6~');
  expect(shown()).toContain('end');
  expect(size(shown()).rows).toBeLessThanOrEqual(24);
  await press(ESC, DOWN, '\r');
  expect(shown()).toContain('Latest output');
  await press('\r', RIGHT, '\r', ESC);
  // Running commands come first.
  expect(opened).toEqual(['r2', 'back']);
});

test('the arrows reach every panel, also empty ones', async () => {
  const { press, shown } = draw(120, 24);
  /** The title in the frame drawn with thick lines. */
  const chosen = () => shown().match(/┃ ([A-Z][a-z]+)/)?.[1];
  await sleep(100);
  const seen = [chosen()];
  for (let i = 0; i < 9; i++) {
    await press(RIGHT);
    seen.push(chosen());
  }
  expect(seen).toEqual(['Plan', 'Build', 'Review', 'Test', 'Blocked', 'Done', 'Agents', 'Commands', 'Activity', 'Plan']);
  await press(LEFT, UP);
  expect(chosen()).toBe('Blocked');
  await press(LEFT, LEFT, DOWN);
  expect(chosen()).toBe('Commands');
  // Within a list, up and down choose first.
  await press(DOWN);
  expect(shown()).toContain('> npm test');
  await press(UP);
  expect(chosen()).toBe('Commands');
  await press(UP);
  expect(chosen()).toBe('Review');
});

test('a long limit name is cut, and its bar stays whole', async () => {
  const usage = [{ agentId: 'claude', limits: [{ label: `5 hours, ${'Gemini Models '.repeat(4)}`, usedPercent: 50, resetsAt: null, reportedAt: NOW }] }];
  const { shown } = draw(120, 24, { ...room, usage } as unknown as RoomState);
  await sleep(100);
  expect(shown()).toContain('  ██████░░░░░░ 50% of 5 hours');
});

test('a working agent shows for how long and what it does now', async () => {
  const output = [{ agentId: 'claude', kind: 'tool', text: 'Read old.md', at: NOW - 90_000 }];
  const starting = draw(120, 24, { ...room, workingSince: { claude: NOW - 80_000 }, output } as unknown as RoomState);
  const reading = draw(120, 24, { ...room, workingSince: { claude: NOW - 80_000 }, output: [...output, { agentId: 'claude', kind: 'tool', text: 'Read app.ts\nmore', at: NOW - 1000 }] } as unknown as RoomState);
  await sleep(100);
  expect(starting.shown()).toContain('Working 1:20');
  expect(starting.shown()).toContain('Starting');
  expect(reading.shown()).toContain('Read app.ts');
  expect(reading.shown()).toContain('85% of 5 hours');
  expect(size(reading.shown())).toEqual({ rows: 24, columns: 120 });
});

test('a small window shows one panel at a time, and an empty room says what to do', async () => {
  const { press, shown } = draw(60, 12);
  await sleep(100);
  expect(shown()).toContain('[Tasks]');
  expect(shown()).toMatch(/> Needs a plan/);
  expect(shown()).not.toContain('npm test');
  await press('\t', '\t');
  expect(shown()).toContain('npm test');
  expect(size(shown())).toMatchObject({ rows: 12 });
  expect(size(shown()).columns).toBeLessThanOrEqual(60);

  const empty = draw(60, 6, { ...room, room: { ...room.room, goal: '' }, tasks: [], agents: [], runs: [], usage: [] } as RoomState);
  await empty.press('\r', DOWN);
  expect(empty.shown()).toContain('/goal <text>');
  expect(size(empty.shown()).rows).toBe(6);
  await empty.press(RIGHT);
  expect(empty.shown()).toContain('/add <agent>');
});
