import { useState, type FormEvent } from 'react';
import { ApiError, type Api } from '../../client/api.ts';
import { Empty, Field, Loading, PageHead, Problem, useAction, useDraft, useLoad, Button } from '../ui.tsx';

export function Rooms({ api, onSignOut }: { api: Api; onSignOut(): void }) {
  const { value, problem, reload } = useLoad(() => api.status().catch((error: unknown) => {
    if (error instanceof ApiError && error.code === 'unauthorized') onSignOut();
    throw error;
  }), api);
  const [search, setSearch] = useState('');
  const found = value?.rooms.filter(({ name, projectPath }) => `${name} ${projectPath}`.toLowerCase().includes(search.trim().toLowerCase())) ?? [];
  return (
    <>
      <PageHead title="Rooms" about="Each room is one project folder and the agents that work in it.">
        <a className="button primary" href="#/new">Create room</a>
      </PageHead>
      {problem && <div className="notice"><p>{problem}</p><Button onClick={reload}>Try again</Button></div>}
      {!value && !problem && <Loading what="rooms" />}
      {value && (
        <>
          {value.rooms.length > 0 && (
            <Field label="Search">{(props) => <input type="search" {...props} value={search} onChange={(event) => setSearch(event.target.value)} />}</Field>
          )}
          <div className="frame rooms">
            {value.rooms.length === 0 && (
              <Empty title="No rooms yet" action={<a className="button primary" href="#/new">Create room</a>}>Create a room for a project to let agents plan, build and check work in it.</Empty>
            )}
            {value.rooms.length > 0 && found.length === 0 && (
              <Empty title="No room matches your search" action={<Button onClick={() => setSearch('')}>Clear search</Button>}>Rooms are found by name and folder.</Empty>
            )}
            {found.map((room) => (
              <a key={room.id} className="row link" href={`#/room/${room.id}`}>
                <span className="grow">
                  <strong>{room.name}</strong>
                  <span className="path">{room.projectPath}</span>
                </span>
                <span className="quiet">{room.pausedReason !== null ? 'Paused' : room.working.length ? `Working: ${room.working.join(', ')}` : 'Nobody is working'}</span>
              </a>
            ))}
          </div>
        </>
      )}
    </>
  );
}

export function NewRoom({ api }: { api: Api }) {
  const [folder, setFolder, clearFolder] = useDraft('room-folder');
  const [name, setName, clearName] = useDraft('room-name');
  const [isTouched, setTouched] = useState(false);
  const { run, isBusy, problem } = useAction();
  const path = folder.trim().replace(/^"(.*)"$/, '$1');
  const wrong = /^([a-z]:[\\/]|\\\\)/i.test(path) ? null : 'Enter the full path of the folder, such as C:\\work\\shop.';
  const suggested = path.split(/[\\/]/).filter(Boolean).at(-1) ?? '';

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (wrong) return document.querySelector<HTMLInputElement>('#folder-field input')?.focus();
    void run(async () => {
      const room = await api.createRoom({ name: name.trim() || suggested, projectPath: path });
      clearFolder();
      clearName();
      window.location.hash = `#/room/${room.id}/add-agent`;
    });
  }
  return (
    <form className="form" onSubmit={submit} noValidate>
      <PageHead title="Create room" about="Agents work on a branch of their own in this folder. Your branch changes only when you merge." />
      <div id="folder-field">
        <Field label="Project folder" hint="A folder under git with at least one commit." problem={isTouched ? wrong : null}>
          {(props) => (
            <input {...props} required placeholder="C:\work\shop" spellCheck={false} value={folder}
              onBlur={() => setTouched(true)} onChange={(event) => { setFolder(event.target.value); setTouched(false); }} />
          )}
        </Field>
      </div>
      <Field label="Name (optional)" hint={suggested && !name ? `Will be "${suggested}".` : undefined}>
        {(props) => <input {...props} value={name} maxLength={200} onChange={(event) => setName(event.target.value)} />}
      </Field>
      <Problem text={problem} />
      <div className="actions form-end"><a className="button plain" href="#/">Cancel</a><Button type="submit" kind="primary" isBusy={isBusy}>Create room</Button></div>
    </form>
  );
}
