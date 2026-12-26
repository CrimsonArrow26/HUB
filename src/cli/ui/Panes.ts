import { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { Agent } from '../../shared/types.ts';
import { safeText } from '../../shared/text.ts';
import type { RoomState } from '../../client/store.ts';
import { h } from './h.ts';
import { turnLines } from '../../client/turns.ts';

/** Narrower than this, text is hard to read. */
export const MIN_PANE = 40;
type Props = { state: RoomState; agents: Agent[]; columns: number; rows: number; canSwitch: boolean };

/** What each working agent writes, side by side, or one at a time if the window is too narrow. */
export function Panes({ state, agents, columns, rows, canSwitch }: Props) {
  const fit = Math.max(1, Math.floor(columns / MIN_PANE));
  const [first, setFirst] = useState(0);
  const isSwitching = agents.length > fit;
  useInput((_typed, key) => {
    if (key.tab) setFirst((first + fit) % agents.length);
  }, { isActive: isSwitching && canSwitch });
  const start = first < agents.length ? first : 0;
  const shown = isSwitching ? agents.slice(start, start + fit) : agents;
  const width = Math.floor(columns / shown.length);
  return h(Box, { flexDirection: 'column', width: columns },
    h(Box, null, ...shown.map((agent) => {
      const task = state.tasks.find(({ holderId }) => holderId === agent.id);
      const height = Math.max(1, rows - 3);
      return h(Box, { key: agent.id, flexDirection: 'column', width, height: rows, borderStyle: 'single', borderColor: 'gray', paddingX: 1, overflow: 'hidden' },
        h(Text, { bold: true, wrap: 'truncate' }, `${agent.name}${task ? `  ${safeText(task.title)}` : ''}`),
        h(Box, { flexDirection: 'column', height, overflow: 'hidden', justifyContent: 'flex-end' },
          ...turnLines(state.output, agent.id).slice(-height).map((line, index) => h(Text, { key: index, wrap: 'truncate' }, line || ' '))));
    })),
    isSwitching ? h(Text, { dimColor: true, wrap: 'truncate' }, `${start + 1}-${Math.min(agents.length, start + fit)} of ${agents.length} working. Tab Next`) : null,
  );
}
