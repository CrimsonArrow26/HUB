import { safeText } from '../shared/text.ts';
import type { TurnOutput } from './api.ts';

/** What an agent wrote in its latest turn, as lines. Pieces of one text arrive separately. */
export function turnLines(output: TurnOutput[], agentId: string): string[] {
  const mine = output.filter((piece) => piece.agentId === agentId);
  const last = mine.at(-1)?.turnId;
  let text = '';
  let before: TurnOutput['kind'] | undefined;
  for (const piece of mine) {
    if (piece.turnId !== last) continue;
    const isApart = piece.kind !== 'text' || before !== 'text';
    text += `${isApart && text && !text.endsWith('\n') ? '\n' : ''}${piece.kind === 'tool' ? '> ' : ''}${piece.text}`;
    before = piece.kind;
  }
  return safeText(text).split('\n').filter((line, index, all) => line.trim() || all[index - 1]?.trim());
}
