import { lazy, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Menu, Pause, Play } from 'lucide-react';
import { ApiError, createApi, type Api } from '../client/api.ts';
import { folderText } from '../client/describe.ts';
import { connectRoom, type RoomClient, type RoomState } from '../client/store.ts';
import { Activity } from './pages/Activity.tsx';
import { AddAgent } from './pages/AddAgent.tsx';
import { Agents } from './pages/Agents.tsx';
import { Goal } from './pages/Goal.tsx';
import { NewRoom, Rooms } from './pages/Rooms.tsx';
import { Notes } from './pages/Notes.tsx';
import { Settings } from './pages/Settings.tsx';
import { Tasks } from './pages/Tasks.tsx';
import { Button, Guard, Loading, Problem, useAction } from './ui.tsx';

/** Loaded when opened, because the terminal view is half of the whole page's code. */
const Commands = lazy(() => import('./pages/Commands.tsx').then((module) => ({ default: module.Commands })));

const KEY = 'agent-hub-key';

/** What every page of a room gets. */
export type RoomProps = { api: Api; state: RoomState; client: RoomClient; rest: string[] };

const pages = [
  { path: '', title: 'Activity', Page: Activity },
  { path: 'tasks', title: 'Tasks', Page: Tasks },
  { path: 'commands', title: 'Commands', Page: Commands },
  { path: 'agents', title: 'Agents', Page: Agents },
  { path: 'notes', title: 'Notes', Page: Notes },
  { path: 'settings', title: 'Settings', Page: Settings },
] as const;
const forms = { goal: Goal, 'add-agent': AddAgent } as const;

const subscribeHash = (fn: () => void) => {
  window.addEventListener('hashchange', fn);
  return () => window.removeEventListener('hashchange', fn);
};

export function App() {
  const hash = useSyncExternalStore(subscribeHash, () => window.location.hash);
  const [token, setToken] = useState(() => localStorage.getItem(KEY));
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    const link = new URLSearchParams(hash.slice(1));
    const code = link.get('sign-in');
    if (!code) return;
    const room = link.get('room');
    // First, so the code leaves the address bar whatever happens.
    window.history.replaceState(null, '', room ? `#/room/${encodeURIComponent(room)}` : '#/');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    fetch('/api/sign-in', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) })
      .then(async (response) => {
        const answer = (await response.json()) as { token?: string; message?: string };
        if (!answer.token) throw new Error(answer.message);
        localStorage.setItem(KEY, answer.token);
        setProblem(null);
        setToken(answer.token);
      })
      .catch((error: Error) => setProblem(error.message));
  }, [hash]);

  const api = useMemo(() => (token ? createApi({ url: window.location.origin, token }) : null), [token]);
  const signOut = () => {
    localStorage.removeItem(KEY);
    setToken(null);
  };
  if (hash.includes('sign-in=')) return <main className="page"><Loading what="Agent Hub" /></main>;
  if (!api) return <SignIn problem={problem} />;

  const [section, id, ...rest] = hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);
  if (section === 'room' && id) return <RoomShell key={id} api={api} id={id} path={rest} onSignOut={signOut} />;
  return (
    <>
      <SkipLink />
      <header className="top"><a className="brand" href="#/">Agent Hub</a></header>
      <main id="main" className="page" tabIndex={-1}>
        {section === 'new' ? <NewRoom api={api} /> : <Rooms api={api} onSignOut={signOut} />}
      </main>
    </>
  );
}

function SignIn({ problem }: { problem: string | null }) {
  return (
    <main className="page sign-in">
      <h1>Agent Hub</h1>
      <p className="prose">This page needs a sign-in link. Run this in PowerShell, in your project folder:</p>
      <pre className="block">hub web</pre>
      <p className="quiet prose">If you have the terminal interface open, type <code>/web</code> there. Each link works once.</p>
      <Problem text={problem} />
    </main>
  );
}

const SkipLink = () => (
  <a className="skip" href="#main" onClick={(event) => {
    event.preventDefault();
    document.getElementById('main')?.focus();
  }}>Skip to main content</a>
);

function RoomShell({ api, id, path, onSignOut }: { api: Api; id: string; path: string[]; onSignOut(): void }) {
  const [problem, setProblem] = useState<Error | null>(null);
  const [client, setClient] = useState<RoomClient | null>(null);
  useEffect(() => {
    const created = connectRoom(api, id, setProblem);
    setClient(created);
    return () => created.close();
  }, [api, id]);
  const state = useSyncExternalStore((fn) => client?.subscribe(fn) ?? (() => {}), () => client?.state() ?? null);
  const [isMenuOpen, setMenuOpen] = useState(false);
  const { run, isBusy, problem: refused } = useAction();
  const main = useRef<HTMLElement>(null);
  const [name = '', ...rest] = path;
  useEffect(() => setMenuOpen(false), [name]);
  const isExpired = problem instanceof ApiError && problem.code === 'unauthorized';
  useEffect(() => {
    if (isExpired) onSignOut();
  }, [isExpired]);

  const page = pages.find((known) => known.path === name);
  const Page = page?.Page ?? (Object.hasOwn(forms, name) ? forms[name as keyof typeof forms] : null);
  const title = page?.title ?? 'Room';
  useEffect(() => {
    const waiting = state?.approvals.length ? `(${state.approvals.length}) ` : '';
    document.title = `${waiting}${title} - ${state?.room.name ?? 'Agent Hub'}`;
  }, [title, state?.room.name, state?.approvals.length]);

  const link = (to: string) => `#/room/${encodeURIComponent(id)}${to && `/${to}`}`;
  const paused = state?.room.pausedReason ?? null;
  const count = { '': state?.approvals.length ?? 0 } as Record<string, number>;
  return (
    <div className="shell" onKeyDown={(event) => event.key === 'Escape' && setMenuOpen(false)}>
      <SkipLink />
      <header className="top">
        <button type="button" className="icon-button menu" aria-label={isMenuOpen ? 'Close menu' : 'Open menu'} aria-expanded={isMenuOpen} aria-controls="nav" onClick={() => setMenuOpen(!isMenuOpen)}>
          <Menu size={18} aria-hidden />
        </button>
        <a className="brand" href="#/">Agent Hub</a>
        <span className="room-name">{state?.room.name}</span>
        <span className="grow quiet folder-state">{state && folderText(state, state.folder)}</span>
        {state && (
          <Button isBusy={isBusy} onClick={() => void run(() => (paused === null ? api.pauseRoom(id) : api.resumeRoom(id)))}>
            {paused === null ? <Pause size={16} aria-hidden /> : <Play size={16} aria-hidden />}
            {paused === null ? 'Pause room' : 'Resume room'}
          </Button>
        )}
      </header>
      <nav id="nav" className={`side ${isMenuOpen ? 'open' : ''}`} aria-label="Room">
        {pages.map(({ path: to, title: text }) => (
          <a key={to} href={link(to)} aria-current={to === name ? 'page' : undefined}>
            {text}{count[to] ? <span className="count">{count[to]} to approve</span> : null}
          </a>
        ))}
        <a href="#/" className="all-rooms">All rooms</a>
      </nav>
      <div className="content">
        <div role="status">
          {state?.connection === 'lost' && <p className="banner">The connection to the hub is lost. Trying again. What you see may be old.</p>}
          {!state && problem && <p className="banner">{problem.message}</p>}
        </div>
        {state && state.approvals.length > 0 && (
          <p className="banner waiting" role="status">{state.approvals.length === 1 ? '1 request waits' : `${state.approvals.length} requests wait`} for your approval. <a href={link('')} onClick={() => document.getElementById('approvals')?.scrollIntoView()}>Show requests</a></p>
        )}
        {paused !== null && <p className="banner">The room is paused, so no agent starts work. {paused}</p>}
        <Problem text={refused} />
        <main id="main" className="page" ref={main} tabIndex={-1}>
          {!state || !client ? (problem ? null : <Loading what="the room" rows={6} />)
            : Page ? <Guard key={`guard-${name}`}><Suspense fallback={<Loading what="the page" />}><Page key={name} api={api} state={state} client={client} rest={rest} /></Suspense></Guard>
              : <p>There is no such page. <a href={link('')}>Open activity</a></p>}
        </main>
      </div>
    </div>
  );
}
