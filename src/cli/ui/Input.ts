import { useEffect, useRef, useState } from 'react';
import { Box, Text, useInput, usePaste, useStdin } from 'ink';
import type { EventEmitter } from 'node:events';
import type { Option, Suggestions } from '../suggest.ts';
import { h } from './h.ts';

type Props = {
  value: string;
  onChange(value: string): void;
  onSubmit(value: string): void;
  suggest(value: string): Suggestions;
  /** The text whose list was closed. It opens again when the text changes. */
  closedFor: string | null;
  onClose(value: string): void;
  /** How many options fit below the input. */
  listRows: number;
  /** With nothing typed, the arrows belong to the dashboard. */
  leavesArrows: boolean;
  isActive: boolean;
  /** Above the input, about what was typed. */
  problem: string | null;
  columns: number;
};

/** What a terminal sends when its window is chosen or left. Ink passes both on as typed text. */
export const FOCUS_IN = '\x1b[I';
const FOCUS_OUT = '\x1b[O';

const HINT = 'Message the room, @name an agent, or / for commands';

/** One text box, with a list of what can be typed next. Enter sends; pasted text and Alt+Enter keep their line breaks. */
export function Input({ value, onChange, onSubmit, suggest, closedFor, onClose, listRows, leavesArrows, isActive, problem, columns }: Props) {
  const [cursor, setCursor] = useState(0);
  const history = useRef<{ entries: string[]; at: number }>({ entries: [], at: 0 });
  // Several keys can arrive before the next drawing, so the newest text is kept here.
  const latest = useRef<{ value: string; cursor: number; chosen: number | null }>({ value, cursor, chosen: null });
  if (latest.current.value !== value) latest.current = { value, cursor: value.length, chosen: null };
  const closed = useRef(closedFor);
  const [, redraw] = useState(0);
  const at = Math.min(latest.current.cursor, value.length);

  function change(next: string, position: number): void {
    const { value: now, chosen } = latest.current;
    latest.current = { value: next, cursor: position, chosen: next === now ? chosen : null };
    if (next !== now) closed.current = null;
    setCursor(position);
    onChange(next);
  }
  function insert(text: string): void {
    const { value: now, cursor: position } = latest.current;
    change(now.slice(0, position) + text + now.slice(position), position + text.length);
  }
  /** Read from the newest text, because Enter can arrive before the list for it is drawn. */
  function list(): Suggestions & { at: number } {
    const { value: now, chosen } = latest.current;
    const found = suggest(now);
    const options = closed.current === now ? [] : found.options;
    return { ...found, options, at: Math.min(chosen ?? found.first, options.length - 1) };
  }
  function step(by: number): void {
    const { options, at: from } = list();
    latest.current.chosen = from < 0 && by < 0 ? options.length - 1 : (from + by + options.length) % options.length;
    redraw((count) => count + 1);
  }
  function send(text: string): void {
    if (text.trim()) {
      history.current.entries.push(text);
      history.current.at = history.current.entries.length;
    }
    onSubmit(text);
  }
  function close(text: string): void {
    closed.current = text;
    onClose(text);
  }
  function recall(step: number): void {
    const { entries } = history.current;
    const next = history.current.at + step;
    if (next < 0 || next > entries.length) return;
    history.current.at = next;
    const text = entries[next] ?? '';
    change(text, text.length);
    // The arrows go on through the history.
    close(text);
  }

  const isFocusReport = useRef(false);
  // Ink reports Backspace and Ctrl+Backspace as the same key. Terminals send them as 7f and 08.
  const isWordKey = useRef(false);
  const { internal_eventEmitter: keys } = useStdin() as unknown as { internal_eventEmitter: EventEmitter };
  // Before useInput's own listener, so that it is known when the key is handled.
  useEffect(() => {
    const onKey = (sent: string) => {
      isWordKey.current = sent === '\b';
      isFocusReport.current = sent === FOCUS_IN || sent === FOCUS_OUT;
    };
    keys.prependListener('input', onKey);
    return () => void keys.off('input', onKey);
  }, [keys]);

  usePaste((text) => insert(text.replace(/\r\n?/g, '\n')), { isActive });
  useInput((typed, key) => {
    if (isFocusReport.current) return;
    const { value: now, cursor: position } = latest.current;
    if (leavesArrows && now === '' && (key.upArrow || key.downArrow)) return;
    const move = (to: number) => change(now, Math.max(0, Math.min(now.length, to)));
    if (key.return) {
      if (key.meta || key.shift) return insert('\n');
      const { options, at: index } = list();
      const option = options[index];
      if (!option || option.text.trim().toLowerCase() === now.trim().toLowerCase()) return send(now);
      change(option.text, option.text.length);
      return option.runs ? send(option.text) : undefined;
    }
    if (key.tab) {
      const { options, at: index } = list();
      const option = options[Math.max(0, index)];
      return option && change(option.text, option.text.length);
    }
    if (key.escape && list().options.length > 0) return close(now);
    if ((key.backspace && (key.meta || isWordKey.current)) || (key.ctrl && typed === 'w')) {
      const start = wordStart(now, position);
      return change(now.slice(0, start) + now.slice(position), start);
    }
    if (key.backspace) return position > 0 ? change(now.slice(0, position - before(now, position)) + now.slice(position), position - before(now, position)) : undefined;
    if (key.delete) return change(now.slice(0, position) + now.slice(position + after(now, position)), position);
    if (key.leftArrow) return move(position - before(now, position));
    if (key.rightArrow) return move(position + after(now, position));
    if (key.home || (key.ctrl && typed === 'a')) return move(0);
    if (key.end || (key.ctrl && typed === 'e')) return move(now.length);
    if (key.ctrl && typed === 'u') return change(now.slice(position), 0);
    if (key.upArrow) return list().options.length > 0 ? step(-1) : recall(-1);
    if (key.downArrow) return list().options.length > 0 ? step(1) : recall(1);
    if (key.ctrl || key.meta || key.escape || !typed) return;
    // Terminals without paste marking send a paste as one piece, with its line breaks inside.
    insert(typed.replace(/\r\n?/g, '\n').replace(/(?!\n)\p{Cc}/gu, ''));
  }, { isActive });

  const { options, at: chosen, usage } = list();
  const under = value.slice(at, at + after(value, at));
  return h(Box, { flexDirection: 'column', width: columns },
    problem !== null && h(Text, { color: 'red' }, problem),
    h(Box, { borderStyle: 'single', borderLeft: false, borderRight: false, borderColor: 'gray' },
      h(Text, null, '> '),
      value === ''
        ? h(Text, null, isActive ? h(Text, { inverse: true }, ' ') : null, h(Text, { dimColor: true }, HINT))
        : h(Text, null, value.slice(0, at), h(Text, { inverse: isActive }, under === '' || under === '\n' ? ` ${under}` : under), value.slice(at + under.length)),
    ),
    options.length > 0 ? h(List, { options, chosen, usage, rows: listRows, columns })
      : usage !== null ? h(Text, { dimColor: true, wrap: 'truncate' }, usage) : null,
  );
}

function List({ options, chosen, usage, rows, columns }: { options: Option[]; chosen: number; usage: string | null; rows: number; columns: number }) {
  const start = Math.max(0, Math.min(chosen - Math.floor(rows / 2), options.length - rows));
  const width = Math.min(Math.max(...options.map(({ label }) => label.length)) + 2, Math.floor(columns / 2));
  const place = chosen < 0 ? `${options.length}` : `${chosen + 1} of ${options.length}`;
  const enter = chosen < 0 ? 'Send as it is' : options[chosen]!.runs ? 'Run' : 'Fill in';
  return h(Box, { flexDirection: 'column', width: columns },
    usage !== null && h(Text, { dimColor: true, wrap: 'truncate' }, usage),
    ...options.slice(start, start + rows).map(({ label, about }, index) => {
      const isChosen = start + index === chosen;
      return h(Box, { key: label, width: columns },
        h(Box, { width: width + 2, flexShrink: 0 }, h(Text, { bold: isChosen, color: isChosen ? 'cyan' : undefined, wrap: 'truncate' }, `${isChosen ? '> ' : '  '}${label}`)),
        h(Box, { flexGrow: 1 }, h(Text, { dimColor: !isChosen, wrap: 'truncate' }, about)));
    }),
    h(Text, { dimColor: true, wrap: 'truncate' }, `${place}   Up/Down Choose   Enter ${enter}   Esc Close`));
}

/** Where the word before a position starts. Spaces after the word go with it, and a line break is a step of its own. */
function wordStart(text: string, at: number): number {
  let start = at;
  while (start > 0 && /[^\S\n]/.test(text[start - 1]!)) start--;
  if (start === at && text[start - 1] === '\n') return start - 1;
  while (start > 0 && /\S/.test(text[start - 1]!)) start--;
  return start;
}

/** How long the character before or after a position is, so an emoji isn't cut in half. */
const before = (text: string, at: number) => ([...text.slice(Math.max(0, at - 2), at)].at(-1)?.length ?? 0);
const after = (text: string, at: number) => ([...text.slice(at, at + 2)][0]?.length ?? 0);
