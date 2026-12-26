import { useState } from 'react';
import { exactText } from '../../shared/text.ts';
import { nameOf } from '../../client/describe.ts';
import type { RoomProps } from '../App.tsx';
import { Button, Confirm, PageHead, Problem, useAction, useLoad } from '../ui.tsx';

export function Settings({ api, state }: RoomProps) {
  const { room, folder } = state;
  const { value, problem, reload } = useLoad(() => api.room(room.id).then(({ allowed }) => allowed), state.runs.length);
  const forgetting = useAction();
  const folderAction = useAction();
  const notes = useLoad(() => api.noteSettings(room.id).then(({ stayHere }) => stayHere), folder.isOpen);
  const changingNotes = useAction();
  const [done, setDone] = useState<string | null>(null);
  const [isClosing, setClosing] = useState(false);
  return (
    <>
      <PageHead title="Settings" about="How this room uses your project." />
      <div className="settings">
        <section>
          <h2>Limits</h2>
          <p className="quiet prose">The room pauses at a limit, so agents can't go on forever. Resuming it starts the counts again.</p>
          <dl className="facts">
            <dt>Turns for this goal</dt><dd>{room.turnsUsed} of {room.turnLimit}</dd>
            <dt>Messages between agents without progress</dt><dd>{room.messagesWithoutProgress} of {room.messageLimit}</dd>
            <dt>Longest turn</dt><dd>{Math.round(room.turnTimeoutMs / 60_000)} minutes</dd>
          </dl>
        </section>
        <section>
          <h2>Commands that run without asking</h2>
          <p className="quiet prose">Besides safe ones like <code>git status</code> and <code>npm test</code>, these exact commands run in this project without your approval.</p>
          <Problem text={problem ?? forgetting.problem} />
          <div className="frame">
            {value?.length === 0 && <p className="pad quiet">None. When an agent asks to run a command, choose "Always allow this command" to add it.</p>}
            {value?.map((command) => (
              <div key={command} className="row">
                <code className="grow">{exactText(command)}</code>
                <Button aria-label={`Ask again for ${command}`} isBusy={forgetting.isBusy} onClick={() => void forgetting.run(() => api.forget(room.id, command).then(reload))}>Ask again</Button>
              </div>
            ))}
          </div>
        </section>
        <section>
          <h2>Project folder</h2>
          <p className="path">{room.projectPath}</p>
          <p className="quiet prose">{folder.isOpen ? 'Agents use this folder on a branch of their own.' : 'Agents have not started, so the folder is as you left it.'}</p>
          <div className="actions">
            {folder.isOpen ? <Button isBusy={folderAction.isBusy} onClick={() => void folderAction.run(async () => { await api.keep(room.id); setDone('Your changes are saved on the room\'s branch.'); })}>Save my own changes</Button>
              : <Button isBusy={folderAction.isBusy} onClick={() => void folderAction.run(() => api.start(room.id))}>Start agents</Button>}
          </div>
          {folder.isOpen && <p className="meta prose">Use this if you edited files in the folder yourself. They are committed under your name.</p>}
          <Problem text={folderAction.problem} />
          <p role="status">{done}</p>
        </section>
        <section>
          <h2>Shared notes</h2>
          {notes.value !== null && notes.value !== undefined && (
            <>
              <p className="quiet prose" role="status">{notes.value ? <>Notes stay on this PC. Git leaves out the files in <code>.hub</code>.</>
                : <>Notes in <code>.hub</code> are committed with the work. After you merge and push, everyone who can see the project can read them.</>}</p>
              <div className="actions">
                <Button isBusy={changingNotes.isBusy} onClick={() => void changingNotes.run(() => api.setNoteSettings(room.id, !notes.value).then(notes.reload))}>{notes.value ? 'Commit notes with the work' : 'Keep notes on this PC only'}</Button>
              </div>
              <p className="meta prose">Applies to every room in this project.</p>
            </>
          )}
          <Problem text={notes.problem ?? changingNotes.problem} />
        </section>
        {folder.isOpen && (
          <section className="danger-zone">
            <h2>End work</h2>
            <p className="quiet prose">Puts the project folder back on your own branch. Work that isn't merged stays on the room's branch.</p>
            {folder.holder ? <p className="prose">{nameOf(state, folder.holder.agentId)} has the folder now. Wait until its turn ends, or stop it on the Agents page.</p>
              : <Button kind="danger" onClick={() => setClosing(true)}>End work in this folder</Button>}
          </section>
        )}
      </div>
      {isClosing && (
        <Confirm title={`End work in "${room.name}"?`} confirm="End work" onClose={() => setClosing(false)} onConfirm={async () => {
          const { branch, reason } = await api.closeRoom(room.id);
          setDone(reason ?? `The folder is back on your branch. The agents' work is on ${branch}.`);
        }}>
          <p>Agents stop taking tasks. Unfinished tasks stay on the list.</p>
        </Confirm>
      )}
    </>
  );
}
