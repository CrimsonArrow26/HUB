import { useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { Api, Run } from '../../client/api.ts';
import { runStatus, runTone, shortId } from '../../client/describe.ts';
import { exactText, safeText } from '../../shared/text.ts';
import { h } from './h.ts';
import { colourOf } from './Rich.ts';

const KEEP = 200_000;
type Props = { api: Api; run: Run; name: string; columns: number; rows: number; isActive: boolean; onBack(): void };

/** One command's output, following its end. Leaving doesn't stop the command. */
export function RunView({ api, run, name, columns, rows, isActive, onBack }: Props) {
  const [read, setRead] = useState({ id: run.id, text: '', next: 0 });
  const [up, setUp] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const { text, next } = read.id === run.id ? read : { text: '', next: 0 };
  useEffect(() => {
    if (next >= run.outputBytes) return;
    let isCurrent = true;
    // Only the end is shown, so a long output isn't read from its start.
    const from = next === 0 ? Math.max(0, run.outputBytes - KEEP) : next;
    api.runOutput(run.id, from).then(
      (part) => {
        if (!isCurrent) return;
        setProblem(null);
        setRead({ id: run.id, text: (text + part.text).slice(-KEEP), next: part.next });
      },
      (error: Error) => isCurrent && setProblem(error.message),
    );
    return () => void (isCurrent = false);
  }, [run.id, run.outputBytes, next]);

  const height = Math.max(3, rows - 4);
  const lines = safeText(text).trimEnd().split('\n');
  const last = Math.max(0, lines.length - height);
  useInput((_typed, key) => {
    if (key.escape) onBack();
    else if (key.pageUp) setUp(Math.min(last, up + height));
    else if (key.pageDown) setUp(Math.max(0, up - height));
  }, { isActive });
  const start = Math.max(0, last - up);
  return h(Box, { flexDirection: 'column', width: columns, height: rows },
    h(Text, { bold: true, wrap: 'truncate' }, `${shortId(run.id)}  ${name}: ${exactText(run.command).replaceAll('\n', ' \\n ')}`),
    h(Text, { wrap: 'truncate' }, h(Text, { color: colourOf({ tone: problem ? 'bad' : runTone(run) }) }, problem ?? runStatus(run)),
      h(Text, { dimColor: true }, `   Esc Back   PgUp/PgDn Scroll${run.status === 'running' ? `   /end ${shortId(run.id)} Stop   /type ${shortId(run.id)} <text>` : ''}`)),
    h(Box, { flexDirection: 'column', height, overflow: 'hidden' },
      ...lines.slice(start, start + height).map((line, index) => h(Text, { key: index, wrap: 'truncate' }, line || ' '))),
  );
}
