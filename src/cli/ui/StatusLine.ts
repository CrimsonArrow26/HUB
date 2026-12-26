import { Box, Text } from 'ink';
import { agentTone, folderText, fullest, statusWords, waitingCount } from '../../client/describe.ts';
import type { RoomState } from '../../client/store.ts';
import { safeText } from '../../shared/text.ts';
import { agentColour } from '../../client/rich.ts';
import { h } from './h.ts';
import { colourOf } from './Rich.ts';

export function StatusLine({ state, columns }: { state: RoomState; columns: number }) {
  const { room, agents, connection } = state;
  const active = agents.filter(({ status }) => status !== 'stopped');
  const running = state.runs.filter(({ status }) => status === 'running').length;
  const parts = [
    folderText(state, state.folder),
    ...(running ? [`${running} ${running === 1 ? 'command' : 'commands'} running, /end stops one`] : []),
    ...(waitingCount(state) ? [`${waitingCount(state)} waiting for approval`] : []),
    ...(connection === 'live' ? [] : [connection === 'lost' ? 'Connection lost. Trying again' : 'Connecting']),
  ];
  return h(Box, { flexDirection: 'column', width: columns },
    room.pausedReason !== null ? h(Text, { color: 'yellow' }, `Paused: ${safeText(room.pausedReason).replace(/\.$/, '')}. /resume to go on`) : null,
    active.length === 0
      ? h(Text, { dimColor: true }, 'No agents. /add <agent> adds one')
      : h(Text, null, ...active.flatMap((agent, index) => {
          const limit = fullest(state.usage.find(({ agentId }) => agentId === agent.id));
          const used = agent.limitedUntil !== null ? ' limit reached' : limit ? ` ${Math.round(limit.usedPercent)}%` : '';
          return [
            index > 0 ? '   ' : '', h(Text, { key: agent.id, bold: true, color: colourOf({ agent: agentColour(agents, agent.id) }) }, agent.name),
            h(Text, { key: `${agent.id}-status`, color: colourOf({ tone: agentTone(agent.status) }) }, ` ${statusWords[agent.status].toLowerCase()}`),
            h(Text, { key: `${agent.id}-used`, dimColor: true }, used),
          ];
        })),
    h(Text, { dimColor: true, wrap: 'truncate' }, parts.join('   ')),
  );
}
