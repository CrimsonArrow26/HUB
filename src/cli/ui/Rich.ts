import { Text } from 'ink';
import stringWidth from 'string-width';
import { diffTone, type Block, type Span, type Tone } from '../../client/rich.ts';
import { h } from './h.ts';

/** One row of the terminal. */
export type Line = Span[];
const tones: Record<Exclude<Tone, 'quiet'>, string> = { good: 'green', bad: 'red', wait: 'yellow', accent: 'cyan' };
/** Each has a contrast of 4.5 to 1 on black and on white, because a terminal can have either, except the last, Antigravity's: the owner asked for a clear cyan. The terminal's own cyan, green, yellow and red alone mean something else. */
const agentColours = ['#1e71e6', '#be580f', '#9552e1', '#22873b', '#d8268e', '#00b7c7'];
const QUIET = { tone: 'quiet' } as const;

export function Lines({ lines, isQuiet = false }: { lines: Line[]; isQuiet?: boolean }) {
  return h(Text, { dimColor: isQuiet }, ...lines.flatMap((line, index) => [index > 0 ? '\n' : '', ...line.map((span, at) => h(Piece, { key: `${index}-${at}`, span }))]));
}

export const colourOf = ({ agent, tone, code }: Omit<Span, 'text'>): string | undefined =>
  agent !== undefined ? agentColours[agent] : tone && tone !== 'quiet' ? tones[tone] : code ? tones.accent : undefined;

function Piece({ span }: { span: Span }) {
  const { text, bold, italic, struck, tone } = span;
  return h(Text, { bold, italic, strikethrough: struck, dimColor: tone === 'quiet' ? true : undefined, color: colourOf(span) }, text);
}

/** Blocks as rows that are never wider than `width`. */
export function layOut(blocks: Block[], width: number, isTight = false): Line[] {
  const fit = Math.max(4, width);
  return blocks.flatMap((block, index) => {
    const isApart = index > 0 && !isTight && blocks[index - 1]!.kind !== 'heading';
    return [...(isApart ? [[]] : []), ...linesOf(block, fit)];
  });
}

function linesOf(block: Block, width: number): Line[] {
  switch (block.kind) {
    case 'text':
      return wrap(block.spans, width);
    case 'heading':
      return wrap(block.spans.map((span) => ({ ...span, bold: true, ...(block.level <= 2 && { tone: 'accent' as const }) })), width);
    case 'code': {
      const isDiff = /^(diff|patch)$/i.test(block.language);
      return block.text.split('\n').flatMap((line) => {
        const tone = isDiff ? diffTone(line) : undefined;
        return cut(line, width - 2).map((text) => [{ text: `  ${text}`, ...(tone && { tone }) }]);
      });
    }
    case 'quote':
      return layOut(block.blocks, width - 2).map((line) => [{ text: '│ ', ...QUIET }, ...line]);
    case 'rule':
      return [[{ text: '─'.repeat(width), ...QUIET }]];
    case 'list': {
      const marks = block.items.map((_item, index) => (block.start === null ? '•' : `${block.start + index}.`));
      const indent = Math.max(...marks.map((mark) => mark.length)) + 1;
      return block.items.flatMap((item, index) => {
        const inside = layOut(item, width - indent, true);
        return (inside.length > 0 ? inside : [[]]).map((line, row): Line => [row === 0 ? { text: marks[index]!.padEnd(indent), tone: 'accent' } : { text: ' '.repeat(indent) }, ...line]);
      });
    }
    case 'table':
      return tableLines(block.head, block.rows, width);
  }
}

/** Narrower columns break most words. */
const MIN_COLUMN = 8;

function tableLines(head: Span[][], rows: Span[][][], width: number): Line[] {
  const bold = head.map((cell) => cell.map((span) => ({ ...span, bold: true })));
  const longest = (cell: Span[]) => Math.max(0, ...cell.map(({ text }) => text).join('').split('\n').map((line) => stringWidth(line)));
  const widths = head.map((cell, column) => Math.max(1, longest(cell), ...rows.map((row) => longest(row[column] ?? []))));
  const room = width - 3 * head.length - 1;
  // The widest columns give up room first.
  for (let over = widths.reduce((sum, each) => sum + each, 0) - room; over > 0; over--) {
    const widest = Math.max(...widths);
    if (widest <= MIN_COLUMN) {
      // Too narrow for columns, so each row becomes a short list.
      return rows.flatMap((row, index) => [
        ...(index > 0 ? [[]] : []),
        ...row.flatMap((cell, column) => wrap([...bold[column]!, { text: ': ' }, ...cell], width)),
      ]);
    }
    widths[widths.indexOf(widest)]!--;
  }
  const border = (left: string, middle: string, right: string): Line => [{ text: left + widths.map((each) => '─'.repeat(each + 2)).join(middle) + right, ...QUIET }];
  const rowLines = (row: Span[][]): Line[] => {
    const cells = widths.map((each, column) => wrap(row[column] ?? [], each));
    return Array.from({ length: Math.max(...cells.map(({ length }) => length)) }, (_none, at) => [
      ...cells.flatMap((lines, column): Line => {
        const line = lines[at] ?? [];
        return [{ text: column === 0 ? '│ ' : ' │ ', ...QUIET }, ...line, { text: ' '.repeat(Math.max(0, widths[column]! - widthOf(line))) }];
      }),
      { text: ' │', ...QUIET },
    ]);
  };
  const body = rows.map(rowLines);
  // Without lines between them, rows of more than one line would run together.
  const isTall = body.some((lines) => lines.length > 1);
  return [
    border('┌', '┬', '┐'), ...rowLines(bold), border('├', '┼', '┤'),
    ...body.flatMap((lines, index) => [...(isTall && index > 0 ? [border('├', '┼', '┤')] : []), ...lines]), border('└', '┴', '┘'),
  ];
}

const widthOf = (line: Line): number => line.reduce((sum, { text }) => sum + stringWidth(text), 0);

/** Breaks at spaces, and inside a word only if it is longer than a row. */
export function wrap(spans: Span[], width: number): Line[] {
  const lines: Line[] = [[]];
  let used = 0;
  let space: Span | null = null;
  let word: Span[] = [];
  const next = () => {
    lines.push([]);
    used = 0;
    space = null;
  };
  const put = (span: Span) => {
    lines.at(-1)!.push(span);
    used += stringWidth(span.text);
  };
  const endWord = () => {
    if (word.length === 0) return;
    const length = widthOf(word);
    const gap = space ? stringWidth(space.text) : 0;
    if (used > 0 && used + gap + length > width) next();
    else if (space && gap < width) put(space);
    space = null;
    for (const span of word) {
      cut(span.text, width, width - used).forEach((text, index) => {
        if (index > 0) next();
        if (text) put({ ...span, text });
      });
    }
    word = [];
  };
  for (const span of spans) {
    for (const text of span.text.split(/(\n| +)/)) {
      if (text === '') continue;
      if (text === '\n') {
        endWord();
        next();
      } else if (text.startsWith(' ')) {
        endWord();
        space = { ...span, text };
      } else word.push({ ...span, text });
    }
  }
  endWord();
  return lines;
}

const characters = new Intl.Segmenter();
/** Pieces that fit, exactly as written. The first may have less room. */
function cut(text: string, width: number, first = width): string[] {
  if (stringWidth(text) <= first) return [text];
  const pieces = [''];
  let used = Math.max(0, width - first);
  for (const { segment } of characters.segment(text)) {
    const size = stringWidth(segment);
    if (used + size > width) {
      pieces.push('');
      used = 0;
    }
    pieces[pieces.length - 1] += segment;
    used += size;
  }
  return pieces;
}
