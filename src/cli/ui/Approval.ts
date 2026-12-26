import { useEffect, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { Approval as Request } from '../../shared/types.ts';
import { exactText, safeText } from '../../shared/text.ts';
import { h } from './h.ts';

export type Answer = 'yes' | 'no' | 'always';
/** Keys pressed before the owner can have read the question don't count. */
export const SETTLE_MS = 500;

type Props = { request: Request; name: string; more: number; hasText: boolean; columns: number; rows: number; onAnswer(answer: Answer): void };
type Line = { text: string; isDim: boolean };

/**
 * What the owner must read, in parts that fit on the screen. A terminal shows only the end of something
 * taller than itself, so a long command could hide how it starts.
 */
export function approvalParts(request: Request, columns: number, rows: number): Line[][] {
  const { command, cwd, shell, title, reason, note } = request;
  // Borders and padding take four columns.
  const wrap = (text: string, isDim: boolean) => wrapped(text, Math.max(10, columns - 4)).map((line) => ({ text: line, isDim }));
  const lines = [
    ...wrap(command ? exactText(command) : safeText(title ?? ''), false),
    ...wrap(`In ${exactText(cwd)}${command ? `, with ${shell === 'cmd' ? 'Windows cmd' : "the agent's own shell"}` : ''}`, true),
    ...wrap(`Why you are asked: ${safeText(reason)}`, true),
    ...(note ? wrap(safeText(note), true) : []),
  ];
  const size = Math.max(4, Math.floor(rows / 3));
  return Array.from({ length: Math.ceil(lines.length / size) }, (_, part) => lines.slice(part * size, (part + 1) * size));
}

/** Breaks lines at exactly this width. Other letters than ASCII count double, as some of them take two columns. */
function wrapped(text: string, width: number): string[] {
  return text.split('\n').flatMap((line) => {
    const lines = [''];
    let used = 0;
    for (const letter of line) {
      const size = letter > '~' ? 2 : 1;
      if (used + size > width) {
        lines.push('');
        used = 0;
      }
      lines[lines.length - 1] += letter;
      used += size;
    }
    return lines;
  });
}

export function Approval({ request, name, more, hasText, columns, rows, onAnswer }: Props) {
  const parts = approvalParts(request, columns, rows);
  // Another size gives other parts, so reading starts again.
  const what = `${request.id} ${columns} ${rows}`;
  const [read, setRead] = useState({ what, part: 0 });
  const part = read.what === what ? read.part : 0;
  const isLast = part === parts.length - 1;
  const isReady = useSettled(`${what} ${part} ${hasText}`);
  useInput((typed, { ctrl, meta }) => {
    // Ctrl+A moves the cursor in the input. It must not approve anything.
    if (ctrl || meta || !isReady()) return;
    const key = typed.toLowerCase();
    if (key === 'm' && !isLast) return setRead({ what, part: part + 1 });
    if (key !== 'n' && !isLast) return;
    if (key === 'y') onAnswer('yes');
    else if (key === 'n') onAnswer('no');
    else if (key === 'a' && request.command) onAnswer('always');
  }, { isActive: !hasText });

  return h(Box, { flexDirection: 'column', width: columns, borderStyle: 'single', borderColor: 'yellow', paddingX: 1 },
    h(Text, { bold: true }, request.command ? `${name} wants to run:` : `${name} asks for permission:`),
    ...parts[part]!.map(({ text, isDim }, index) => h(Text, { key: index, dimColor: isDim }, text || ' ')),
    parts.length > 1 ? h(Text, { color: 'yellow' }, `Part ${part + 1} of ${parts.length}.${isLast ? '' : ' Read all of it before you allow it.'}`) : null,
    h(Text, null, hasText ? 'Send or clear your text to answer.' : !isLast ? 'm Next part   n Deny   /deny <reason>' : `y Run once   n Deny${request.command ? '   a Always allow this exact command' : ''}   /deny <reason>`),
    more > 0 ? h(Text, { dimColor: true }, `${more} more waiting`) : null,
  );
}

export function Question({ question, hasText, columns, onAnswer }: { question: string; hasText: boolean; columns: number; onAnswer(yes: boolean): void }) {
  const isReady = useSettled(`${question} ${hasText}`);
  useInput((typed, key) => {
    if (key.ctrl || key.meta || !isReady()) return;
    if (typed.toLowerCase() === 'y') onAnswer(true);
    else if (typed.toLowerCase() === 'n' || key.escape) onAnswer(false);
  }, { isActive: !hasText });
  return h(Box, { flexDirection: 'column', width: columns, borderStyle: 'single', paddingX: 1 },
    h(Text, { bold: true }, safeText(question)),
    h(Text, null, hasText ? 'Send or clear your text to answer.' : 'y Yes   n No'),
  );
}

/** Whether the same question has been on screen long enough. */
function useSettled(what: string): () => boolean {
  const since = useRef(Date.now());
  const [shown, setShown] = useState(what);
  useEffect(() => {
    since.current = Date.now();
    setShown(what);
  }, [what]);
  return () => shown === what && Date.now() - since.current >= SETTLE_MS;
}
