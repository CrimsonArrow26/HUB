import type { TurnOutput } from './api.ts';
import { parseRich, say, type Block } from './rich.ts';
import { safeText } from '../shared/text.ts';

const known = new WeakMap<TurnOutput[], Map<string, Block[]>>();

/** What an agent wrote in its latest turn. Pieces of one text arrive separately. */
export function turnBlocks(output: TurnOutput[], agentId: string): Block[] {
  // The interface redraws at every key, and the list is a new one after each change.
  const read = known.get(output) ?? new Map<string, Block[]>();
  known.set(output, read);
  const before = read.get(agentId);
  if (before) return before;
  const mine = output.filter((piece) => piece.agentId === agentId);
  const last = mine.at(-1)?.turnId;
  const parts: { kind: TurnOutput['kind']; text: string }[] = [];
  for (const { turnId, kind, text } of mine) {
    if (turnId !== last) continue;
    const part = parts.at(-1);
    if (part?.kind === kind) part.text += kind === 'text' ? text : `\n${text}`;
    else parts.push({ kind, text });
  }
  const blocks = parts.flatMap(({ kind, text }) => {
    if (kind === 'text') return parseRich(text);
    return [say(kind === 'tool' ? safeText(text).split('\n').map((line) => `> ${line}`).join('\n') : safeText(text), { tone: kind === 'tool' ? 'quiet' : 'bad' })];
  });
  read.set(agentId, blocks);
  return blocks;
}
