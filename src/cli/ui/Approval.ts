import { useEffect, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { Approval as Request } from '../../shared/types.ts';
import { exactText, safeText } from '../../shared/text.ts';
import { h } from './h.ts';

export type Answer = 'yes' | 'no' | 'always';
/** Keys pressed before the owner can have read the question don't count. */
export const SETTLE_MS = 500;

type Props = { request: Request; name: string; more: number; hasText: boolean; columns: number; onAnswer(answer: Answer): void };

export function Approval({ request, name, more, hasText, columns, onAnswer }: Props) {
  const isReady = useSettled(`${request.id} ${hasText}`);
  useInput((typed) => {
    if (!isReady()) return;
    const key = typed.toLowerCase();
    if (key === 'y') onAnswer('yes');
    else if (key === 'n') onAnswer('no');
    else if (key === 'a' && request.command) onAnswer('always');
  }, { isActive: !hasText });

  return h(Box, { flexDirection: 'column', width: columns, borderStyle: 'single', borderColor: 'yellow', paddingX: 1 },
    h(Text, { bold: true }, request.command ? `${name} wants to run:` : `${name} asks for permission:`),
    h(Text, null, request.command ? exactText(request.command) : safeText(request.title ?? '')),
    h(Text, { dimColor: true }, `In ${exactText(request.cwd)}${request.command ? `, with ${request.shell === 'cmd' ? 'Windows cmd' : "the agent's own shell"}` : ''}`),
    h(Text, { dimColor: true }, `Why you are asked: ${safeText(request.reason)}`),
    request.note ? h(Text, { dimColor: true }, safeText(request.note)) : null,
    h(Text, null, hasText ? 'Send or clear your text to answer.' : `y Run once   n Deny${request.command ? '   a Always allow this exact command' : ''}   /deny <reason>`),
    more > 0 ? h(Text, { dimColor: true }, `${more} more waiting`) : null,
  );
}

export function Question({ question, hasText, columns, onAnswer }: { question: string; hasText: boolean; columns: number; onAnswer(yes: boolean): void }) {
  const isReady = useSettled(`${question} ${hasText}`);
  useInput((typed, key) => {
    if (!isReady()) return;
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
