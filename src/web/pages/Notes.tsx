import { useEffect, useRef, useState } from 'react';
import { noteFiles, type NoteFile } from '../../shared/types.ts';
import type { RoomProps } from '../App.tsx';
import { Rich } from '../Rich.tsx';
import { Empty, Loading, PageHead, Problem, useLoad } from '../ui.tsx';

const about: Record<NoteFile, string> = {
  plan: 'The current plan of each task.', decisions: 'Choices agents made, and why.', risks: 'What could go wrong.',
  questions: 'What agents need to know.', findings: 'What agents found out about the project.', progress: 'Finished steps.',
};

export function Notes({ api, state, client, rest }: RoomProps) {
  const file = noteFiles.find((known) => known === rest[0]) ?? 'plan';
  const tabs = useRef<HTMLElement>(null);
  // On a phone the open file can be past the edge.
  useEffect(() => {
    void tabs.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [file]);
  const [added, setAdded] = useState(0);
  useEffect(() => client.onEvent(({ type }) => type === 'note.added' && setAdded((count) => count + 1)), [client]);
  const { value, problem } = useLoad(() => api.notes(state.room.id, file), `${file} ${added}`);
  return (
    <>
      <PageHead title="Notes" about={<>Shared by all agents, in the project's <code>.hub</code> folder. Each entry shows who wrote it and when.</>} />
      <nav ref={tabs} className="tabs" aria-label="Files">
        {noteFiles.map((known) => <a key={known} href={`#/room/${state.room.id}/notes/${known}`} aria-current={known === file ? 'page' : undefined}>{known}</a>)}
      </nav>
      <p className="quiet">{about[file]}</p>
      <Problem text={problem ?? value?.problem ?? null} />
      {!value && !problem && <Loading what="notes" />}
      {value && (
        <ol className="frame feed" reversed>
          {value.notes.length === 0 && <li><Empty title={`Nothing in ${file}.md yet`} action={<a className="button primary" href={`#/room/${state.room.id}/goal`}>Set goal</a>}>Agents add to it while they work on a goal.</Empty></li>}
          {value.notes.toReversed().map((note) => (
            <li key={note.id}>
              <header><strong>{note.title}</strong><span className="quiet"> {note.byName}{note.byRoles.length > 0 && ` (${note.byRoles.join(', ')})`}</span><time className="meta">{new Date(note.createdAt).toLocaleString()}</time></header>
              <Rich text={note.text} />
            </li>
          ))}
        </ol>
      )}
    </>
  );
}
