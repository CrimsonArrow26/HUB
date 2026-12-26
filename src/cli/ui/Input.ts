import { useRef, useState } from 'react';
import { Box, Text, useInput, usePaste } from 'ink';
import { h } from './h.ts';

type Props = {
  value: string;
  onChange(value: string): void;
  onSubmit(value: string): void;
  onTab(value: string): string;
  isActive: boolean;
  /** Above the input, about what was typed. */
  problem: string | null;
  columns: number;
};

const HINT = 'Message the room, @name an agent, or /help';

/** One text box. Enter sends; pasted text and Alt+Enter keep their line breaks. */
export function Input({ value, onChange, onSubmit, onTab, isActive, problem, columns }: Props) {
  const [cursor, setCursor] = useState(0);
  const history = useRef<{ entries: string[]; at: number }>({ entries: [], at: 0 });
  // Several keys can arrive before the next drawing, so the newest text is kept here.
  const latest = useRef({ value, cursor });
  if (latest.current.value !== value) latest.current = { value, cursor: value.length };
  const at = Math.min(latest.current.cursor, value.length);

  function change(next: string, position: number): void {
    latest.current = { value: next, cursor: position };
    setCursor(position);
    onChange(next);
  }
  function insert(text: string): void {
    const { value: now, cursor: position } = latest.current;
    change(now.slice(0, position) + text + now.slice(position), position + text.length);
  }
  function recall(step: number): void {
    const { entries } = history.current;
    const next = history.current.at + step;
    if (next < 0 || next > entries.length) return;
    history.current.at = next;
    const text = entries[next] ?? '';
    change(text, text.length);
  }

  usePaste((text) => insert(text.replace(/\r\n?/g, '\n')), { isActive });
  useInput((typed, key) => {
    const { value: now, cursor: position } = latest.current;
    const move = (to: number) => change(now, Math.max(0, Math.min(now.length, to)));
    if (key.return) {
      if (key.meta || key.shift) return insert('\n');
      if (now.trim()) {
        history.current.entries.push(now);
        history.current.at = history.current.entries.length;
      }
      return onSubmit(now);
    }
    if (key.tab) {
      const completed = onTab(now);
      return change(completed, completed.length);
    }
    if (key.backspace) return position > 0 ? change(now.slice(0, position - before(now, position)) + now.slice(position), position - before(now, position)) : undefined;
    if (key.delete) return change(now.slice(0, position) + now.slice(position + after(now, position)), position);
    if (key.leftArrow) return move(position - before(now, position));
    if (key.rightArrow) return move(position + after(now, position));
    if (key.home || (key.ctrl && typed === 'a')) return move(0);
    if (key.end || (key.ctrl && typed === 'e')) return move(now.length);
    if (key.ctrl && typed === 'u') return change(now.slice(position), 0);
    if (key.upArrow) return recall(-1);
    if (key.downArrow) return recall(1);
    if (key.ctrl || key.meta || key.escape || !typed) return;
    // Terminals without paste marking send a paste as one piece, with its line breaks inside.
    insert(typed.replace(/\r\n?/g, '\n').replace(/(?!\n)\p{Cc}/gu, ''));
  }, { isActive });

  const under = value.slice(at, at + after(value, at));
  return h(Box, { flexDirection: 'column', width: columns },
    problem !== null && h(Text, { color: 'red' }, problem),
    h(Box, { borderStyle: 'single', borderLeft: false, borderRight: false, borderColor: 'gray' },
      h(Text, null, '> '),
      value === ''
        ? h(Text, null, isActive ? h(Text, { inverse: true }, ' ') : null, h(Text, { dimColor: true }, HINT))
        : h(Text, null, value.slice(0, at), h(Text, { inverse: isActive }, under === '' || under === '\n' ? ` ${under}` : under), value.slice(at + under.length)),
    ),
  );
}

/** How long the character before or after a position is, so an emoji isn't cut in half. */
const before = (text: string, at: number) => ([...text.slice(Math.max(0, at - 2), at)].at(-1)?.length ?? 0);
const after = (text: string, at: number) => ([...text.slice(at, at + 2)][0]?.length ?? 0);
