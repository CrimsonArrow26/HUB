import { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { agentTone, currentStep, fullest, isOpenTask, limitTone, nameOf, runStatus, runTone, shortId, stages, statusWords, stopwatch, taskTone, taskWords, usageLines } from '../../client/describe.ts';
import type { RoomState } from '../../client/store.ts';
import { turnBlocks } from '../../client/turns.ts';
import { agentColour, flatText, parseRich, say, type Block } from '../../client/rich.ts';
import { exactText, safeText } from '../../shared/text.ts';
import type { Task } from '../../shared/types.ts';
import { timeOf, type FeedItem } from './feed.ts';
import { h } from './h.ts';
import { colourOf, layOut, Lines } from './Rich.ts';

/** With less room than this, one panel is shown at a time. */
const WIDE = { columns: 96, rows: 17 };
/** Enough for the name of a stage without tasks, so that the others get the room for titles. */
const EMPTY_STAGE = 13;
const ACCENT = 'cyan';
const panels = ['Tasks', 'Agents', 'Commands', 'Activity'] as const;
type Panel = (typeof panels)[number];
/** What is open instead of the panels. `blocks` is the answer to a typed command. */
export type Detail = { kind: 'task' | 'agent'; id: string } | { kind: 'text'; title: string; blocks: Block[] };

type Props = {
  state: RoomState; items: FeedItem[]; columns: number; rows: number; now: number;
  /** Off while something is typed or asked, because the keys belong to that. */
  isActive: boolean;
  detail: Detail | null;
  onDetail(detail: Detail | null): void;
  onRun(runId: string): void;
  onBack(): void;
};

/** The whole room at a glance: tasks by stage, agents with their limits, commands and what happened last. */
export function Dashboard({ state, items, columns, rows, now, isActive, detail, onDetail, onRun, onBack }: Props) {
  const [panel, setPanel] = useState<Panel>('Tasks');
  const [chosen, setChosen] = useState<Partial<Record<Panel, string>>>({});
  /** The stage the owner went to. A chosen task that moves on takes the choice with it. */
  const [stage, setStage] = useState<number | null>(null);
  const [up, setUp] = useState(0);
  const isWide = columns >= WIDE.columns && rows >= WIDE.rows;
  const board = stages.map(({ title, statuses }) => ({ title, cards: state.tasks.filter(({ status }) => statuses.includes(status)) }));
  const tasks = board.flatMap(({ cards }) => cards);
  const withChosen = board.findIndex(({ cards }) => cards.some(({ id }) => id === chosen.Tasks));
  const stageAt = withChosen >= 0 ? withChosen : (stage ?? Math.max(0, board.findIndex(({ cards }) => cards.length > 0)));
  const agents = state.agents.filter(({ status }) => status !== 'stopped');
  const runs = state.runs.toSorted((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || b.createdAt - a.createdAt);
  const ids: Record<Panel, string[]> = { Tasks: (isWide ? board[stageAt]!.cards : tasks).map(({ id }) => id), Agents: agents.map(({ id }) => id), Commands: runs.map(({ id }) => id), Activity: [] };
  // By id, so that the choice stays on the same thing when the list changes.
  const at = (which: Panel) => Math.max(0, ids[which].indexOf(chosen[which] ?? ''));
  const chosenIn = (which: Panel) => (panel === which && !detail ? ids[which][at(which)] : undefined);

  const inside = Math.max(1, rows - 4);
  const lines = detail ? layOut(detailBlocks(detail, state, now), columns - 4) : [];
  const last = Math.max(0, lines.length - inside);
  const top = Math.min(up, last);

  useInput((_typed, key) => {
    if (detail) {
      if (key.escape || key.return) onDetail(null);
      else if (key.upArrow) setUp(Math.max(0, top - 1));
      else if (key.downArrow) setUp(Math.min(last, top + 1));
      else if (key.pageUp) setUp(Math.max(0, top - inside));
      else if (key.pageDown) setUp(Math.min(last, top + inside));
      return;
    }
    const go = (by: number) => setPanel(panels[(panels.indexOf(panel) + by + panels.length) % panels.length]!);
    const step = (by: number) => {
      const list = ids[panel];
      if (list.length > 0) setChosen({ ...chosen, [panel]: list[Math.max(0, Math.min(list.length - 1, at(panel) + by))]! });
    };
    const goToStage = (index: number) => {
      setPanel('Tasks');
      setStage(index);
      setChosen({ ...chosen, Tasks: board[index]!.cards[0]?.id });
    };
    if (key.escape) return onBack();
    if (key.tab) return go(key.shift ? -1 : 1);
    if (isWide) {
      // The arrows go where the panels are: stages above, three panels below. After the end of a row comes the other row.
      const below = panels.slice(1);
      const column = below.indexOf(panel);
      if (key.leftArrow || key.rightArrow) {
        const next = (column < 0 ? stageAt : stages.length + column) + (key.rightArrow ? 1 : -1);
        const place = (next + stages.length + below.length) % (stages.length + below.length);
        return place < stages.length ? goToStage(place) : setPanel(below[place - stages.length]!);
      }
      if (key.downArrow && column < 0 && at('Tasks') >= ids.Tasks.length - 1) return setPanel(below[Math.floor((stageAt * below.length) / stages.length)]!);
      if (key.upArrow && column >= 0 && at(panel) === 0) return goToStage((column * stages.length) / below.length);
    }
    if (key.rightArrow) return go(1);
    if (key.leftArrow) return go(-1);
    if (key.upArrow) return step(-1);
    if (key.downArrow) return step(1);
    const id = ids[panel][at(panel)];
    if (!key.return || !id) return;
    setUp(0);
    if (panel === 'Commands') onRun(id);
    else onDetail({ kind: panel === 'Tasks' ? 'task' : 'agent', id });
  }, { isActive });

  const done = state.tasks.filter(({ status }) => status === 'done').length;
  const counted = state.tasks.filter(({ status }) => status !== 'cancelled').length;
  const header = h(Box, { width: columns, height: 1 },
    h(Box, { flexGrow: 1, flexShrink: 1 }, h(Text, { bold: true, wrap: 'truncate' }, state.room.goal ? oneLine(state.room.goal) : `${state.room.name}: no goal yet. /goal <text> starts work`)),
    counted > 0 ? h(Box, { flexShrink: 0, marginLeft: 2 }, h(Bar, { percent: (done / counted) * 100, width: 12 }), h(Text, null, ` ${done} of ${counted} done`)) : null);
  const hint = (text: string) => h(Text, { dimColor: true, wrap: 'truncate' }, text);

  if (detail) {
    const place = last > 0 ? `   ${top + 1}-${Math.min(lines.length, top + inside)} of ${lines.length}   Up/Down Scroll` : '';
    return h(Box, { flexDirection: 'column', width: columns, height: rows, overflow: 'hidden' },
      h(Frame, { title: detailTitle(detail, state), width: columns, height: rows - 1, isChosen: true },
        h(Lines, { lines: lines.slice(top, top + inside) })),
      hint(`Esc Back${place}`));
  }

  const taskRows = (task: Task, isChosen: boolean) => {
    const who = task.holderId ?? task.assignedTo;
    return h(Box, { key: task.id, flexDirection: 'column', height: 2, flexShrink: 0 },
      h(Row, { isChosen }, oneLine(task.title)),
      h(Text, { dimColor: true, wrap: 'truncate' }, `  ${isOpenTask(task) ? (who ? nameOf(state, who) : 'Nobody yet') : taskWords[task.status]}`));
  };
  const drawBoard = (width: number, height: number) => {
    const used = board.filter(({ cards }) => cards.length > 0).length;
    const each = Math.floor((width - (stages.length - used) * EMPTY_STAGE) / Math.max(1, used));
    return h(Box, { key: 'Tasks', width, height },
      ...board.map(({ title, cards }, index) => {
        const mine = cards.findIndex(({ id }) => id === chosenIn('Tasks'));
        return h(Frame, {
          key: title, title: `${title} ${cards.length}`, width: cards.length > 0 ? each : used > 0 ? EMPTY_STAGE : Math.floor(width / stages.length), height,
          isChosen: panel === 'Tasks' && index === stageAt,
        }, ...around(cards, mine, Math.floor((height - 3) / 2)).map((task) => taskRows(task, task.id === chosenIn('Tasks'))));
      }));
  };
  const taskList = (width: number, height: number) => h(Frame, { key: 'Tasks', title: `Tasks ${tasks.length}`, width, height, isChosen: true },
    tasks.length === 0 ? hint('No tasks. /goal <text> adds the first') : null,
    ...around(tasks, at('Tasks'), height - 3).map((task) => h(Row, { key: task.id, isChosen: task.id === chosenIn('Tasks') },
      h(Text, { color: colourOf({ tone: taskTone(task.status) }) }, taskWords[task.status].padEnd(15)), oneLine(task.title))));
  /** One more for what an agent is doing. */
  const agentRows = agents.some(({ id }) => state.workingSince[id] !== undefined) ? 3 : 2;
  const agentList = (width: number, height: number) => h(Frame, { key: 'Agents', title: `Agents ${agents.length}`, width, height, isChosen: panel === 'Agents' },
    agents.length === 0 ? hint('No agents. /add <agent> adds one') : null,
    ...around(agents, at('Agents'), Math.floor((height - 3) / agentRows)).map((agent) => {
      const since = state.workingSince[agent.id];
      const limit = fullest(state.usage.find(({ agentId }) => agentId === agent.id));
      const holds = state.folder.holder?.agentId === agent.id ? ', has the folder' : '';
      return h(Box, { key: agent.id, flexDirection: 'column', height: agentRows, flexShrink: 0 },
        h(Row, { isChosen: agent.id === chosenIn('Agents') },
          h(Text, { bold: true, color: colourOf({ agent: agentColour(state.agents, agent.id) }) }, agent.name),
          h(Text, { color: colourOf({ tone: agentTone(agent.status) }) }, `  ${statusWords[agent.status]}${since === undefined ? '' : ` ${stopwatch(now - since)}`}`), holds),
        since === undefined ? null : h(Text, { wrap: 'truncate' }, `  ${currentStep(state, agent.id)}`),
        h(Box, { height: 1 }, h(Box, { flexShrink: 0 }, h(Text, null, '  ')),
          limit ? h(Box, { flexShrink: 0 }, h(Bar, { percent: limit.usedPercent, width: Math.max(4, Math.min(12, width - 26)), isLimit: true })) : null,
          h(Text, { dimColor: true, wrap: 'truncate' }, limit ? ` ${Math.round(limit.usedPercent)}% of ${oneLine(limit.label)}` : 'Limits not reported')));
    }));
  const runList = (width: number, height: number) => h(Frame, { key: 'Commands', title: `Commands ${runs.length}`, width, height, isChosen: panel === 'Commands' },
    runs.length === 0 ? hint('Agents have run none yet') : null,
    ...around(runs, at('Commands'), Math.floor((height - 3) / 2)).map((run) => h(Box, { key: run.id, flexDirection: 'column', height: 2, flexShrink: 0 },
      h(Row, { isChosen: run.id === chosenIn('Commands') }, exactText(run.command).replaceAll('\n', ' ')),
      h(Text, { wrap: 'truncate' }, `  ${shortId(run.id)}  `, h(Text, { color: colourOf({ tone: runTone(run) }) }, runStatus(run)), h(Text, { dimColor: true }, `, ${nameOf(state, run.agentId)}`)))));
  const activity = (width: number, height: number) => h(Frame, { key: 'Activity', title: 'Activity', width, height, isChosen: panel === 'Activity' },
    ...items.filter((item) => item.at !== null).slice(-Math.max(1, height - 3)).map((item) =>
      h(Text, { key: item.key, wrap: 'truncate', dimColor: item.quiet }, `${timeOf(item)} `, h(Text, { bold: item.agent !== undefined, color: colourOf(item) }, item.who), `: ${item.blocks ? flatText(item.blocks) : oneLine(item.text)}`)));

  const keys = hint(`${isWide ? 'Arrows Move' : 'Left/Right Panel   Up/Down Choose'}   Enter Open   Esc Close dashboard   Type / for commands`);
  if (isWide) {
    const upper = Math.ceil((rows - 2) / 2);
    const lower = rows - 2 - upper;
    const third = Math.floor(columns / 3);
    return h(Box, { flexDirection: 'column', width: columns, height: rows, overflow: 'hidden' }, header, drawBoard(columns, upper),
      h(Box, { height: lower }, agentList(third, lower), runList(third, lower), activity(columns - 2 * third, lower)), keys);
  }
  const only = { Tasks: taskList, Agents: agentList, Commands: runList, Activity: activity }[panel];
  return h(Box, { flexDirection: 'column', width: columns, height: rows, overflow: 'hidden' }, header,
    h(Text, { wrap: 'truncate' }, ...panels.map((name) => h(Text, { key: name, bold: name === panel, dimColor: name !== panel }, name === panel ? `[${name}] ` : ` ${name}  `))),
    only(columns, rows - 3), keys);
}

type FrameProps = { title: string; width: number; height: number; isChosen: boolean; children?: React.ReactNode };

function Frame({ title, width, height, isChosen, children }: FrameProps) {
  return h(Box, { flexDirection: 'column', width, height, flexShrink: 0, borderStyle: isChosen ? 'bold' : 'single', borderColor: isChosen ? ACCENT : 'gray', paddingX: 1, overflow: 'hidden' },
    h(Text, { bold: true, wrap: 'truncate' }, title), children);
}

function Row({ isChosen, children }: { isChosen: boolean; children?: React.ReactNode }) {
  return h(Text, { wrap: 'truncate', bold: isChosen, color: isChosen ? ACCENT : undefined }, isChosen ? '> ' : '  ', children);
}

/** Always next to its number, so the colour and length only repeat it. */
function Bar({ percent, width, isLimit = false }: { percent: number; width: number; isLimit?: boolean }) {
  const full = Math.round((Math.max(0, Math.min(100, percent)) / 100) * width);
  return h(Text, { color: isLimit ? colourOf({ tone: limitTone(percent) }) : ACCENT }, '█'.repeat(full), h(Text, { color: 'gray' }, '░'.repeat(width - full)));
}

function detailTitle(detail: Detail, state: RoomState): string {
  if (detail.kind === 'text') return detail.title;
  if (detail.kind === 'agent') return nameOf(state, detail.id);
  return oneLine(state.tasks.find(({ id }) => id === detail.id)?.title ?? 'This task is gone');
}

function detailBlocks(detail: Detail, state: RoomState, now: number): Block[] {
  if (detail.kind === 'text') return detail.blocks;
  const heading = (text: string): Block => ({ kind: 'heading', level: 2, spans: [{ text }] });
  if (detail.kind === 'agent') {
    const agent = state.agents.find(({ id }) => id === detail.id);
    if (!agent) return [];
    const output = turnBlocks(state.output, agent.id);
    return [
      { kind: 'text', spans: [
        { text: statusWords[agent.status], tone: agentTone(agent.status) },
        { text: `${agent.statusReason ? `: ${safeText(agent.statusReason)}` : ''}\n${agent.platform}, ${agent.roles.join(', ')}, ${agent.model ?? 'default model'}, ${agent.level}\n${usageLines(state.usage.find(({ agentId }) => agentId === agent.id), now).map(safeText).join('\n')}` },
      ] },
      heading('Latest output'), ...(output.length > 0 ? output : [say('Nothing yet')]),
    ];
  }
  const task = state.tasks.find(({ id }) => id === detail.id);
  if (!task) return [];
  const who = task.holderId ?? task.assignedTo;
  return [
    { kind: 'text', spans: [
      { text: taskWords[task.status], tone: taskTone(task.status) },
      { text: `${isOpenTask(task) ? `, ${who ? nameOf(state, who) : 'nobody yet'}` : ''}\nSize: ${task.size ?? 'not set'}. Sent back: ${task.sendBacks}${task.assignReason ? `\n${safeText(task.assignReason)}` : ''}` },
    ] },
    ...parseRich(task.detail), heading('Plan'), ...(task.plan ? parseRich(task.plan) : [say('No plan yet')]),
  ];
}

const oneLine = (text: string) => safeText(text).replace(/\s*\n\s*/g, ' ');

/** The part of a list that fits, with the chosen entry in it. */
function around<T>(list: T[], chosen: number, count: number): T[] {
  const fit = Math.max(1, count);
  const start = Math.max(0, Math.min(chosen - Math.floor(fit / 2), list.length - fit));
  return list.slice(start, start + fit);
}
