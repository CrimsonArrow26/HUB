import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { clock, nameOf, statusWords } from '../../client/describe.ts';
import { turnLines } from '../../client/turns.ts';
import type { RoomProps } from '../App.tsx';
import { Button, Empty, PageHead, Problem, useAction, useDraft } from '../ui.tsx';
import { Approvals } from './Approvals.tsx';

export function Activity({ api, state }: RoomProps) {
  const { room, agents, messages } = state;
  const working = agents.filter(({ status }) => status === 'working');
  const shown = messages.filter(({ from, to }) => from !== 'hub' || to === 'user' || to === 'all');
  const isAtEnd = useRef(true);
  useEffect(() => {
    const onScroll = () => void (isAtEnd.current = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 80);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  // Follows new messages, unless the owner scrolled up to read.
  useLayoutEffect(() => {
    if (!isAtEnd.current) return;
    // A request can be taller than a phone's screen, so its start is what must show.
    if (state.approvals.length) document.getElementById('approvals')?.scrollIntoView();
    else window.scrollTo(0, document.documentElement.scrollHeight);
  }, [shown.at(-1)?.id, state.approvals.length]);

  return (
    <>
      <PageHead title="Activity" about={room.goal ? <><strong>Goal:</strong> <span className="goal">{room.goal}</span></> : 'What agents say to you and to each other.'}>
        <a className={`button ${room.goal ? 'plain' : 'primary'}`} href={`#/room/${room.id}/goal`}>Set goal</a>
      </PageHead>
      {working.length > 0 && (
        <section className={`panes ${working.length > 1 ? 'many' : ''}`} aria-label="Working now">
          {working.map((agent) => {
            const task = state.tasks.find(({ holderId }) => holderId === agent.id);
            const lines = turnLines(state.output, agent.id).slice(-12);
            return (
              <article key={agent.id} className="pane">
                <h2>{agent.name} <span className="quiet">{task ? task.title : 'Working'}</span></h2>
                <pre>{lines.length ? lines.join('\n') : 'Nothing written yet.'}</pre>
              </article>
            );
          })}
        </section>
      )}
      <ol className="frame feed" aria-label="Messages">
        {shown.length === 0 && (
          <li>
            <Empty
              title="No messages yet"
              action={agents.length ? <a className="button primary" href={`#/room/${room.id}/goal`}>Set goal</a> : <a className="button primary" href={`#/room/${room.id}/add-agent`}>Add agent</a>}
            >
              {agents.length ? 'Set a goal, and agents report here while they plan, build and check it.' : 'Add an agent first. Then set a goal, and progress shows here.'}
            </Empty>
          </li>
        )}
        {shown.map((message) => (
          <li key={message.id} className={message.from === 'hub' ? 'quiet' : ''}>
            <header>
              <strong>{nameOf(state, message.from)}</strong>
              {message.from !== 'hub' && message.to !== 'all' && <span className="quiet"> to {nameOf(state, message.to)}</span>}
              <time className="meta" dateTime={new Date(message.createdAt).toISOString()}>{clock(message.createdAt)}</time>
            </header>
            <p className="text">{message.text}</p>
          </li>
        ))}
      </ol>
      <Approvals api={api} state={state} />
      <div className={`dock ${state.approvals.length ? 'still' : ''}`}>
        <Composer api={api} state={state} />
      </div>
    </>
  );
}

function Composer({ api, state }: Pick<RoomProps, 'api' | 'state'>) {
  const { room, agents } = state;
  const [text, setText, clear] = useDraft(`message-${room.id}`);
  const [to, setTo] = useState('all');
  const { run, isBusy, problem, clear: clearProblem } = useAction();
  const reachable = agents.filter(({ status }) => status !== 'stopped');
  const target = reachable.find(({ id }) => id === to);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (text.trim()) void run(() => api.send(room.id, target?.name ?? 'all', text.trim()).then(clear));
  }
  return (
    <form className="composer" onSubmit={submit}>
      <label className="to">Send to
        <select value={target ? to : 'all'} onChange={(event) => setTo(event.target.value)}>
          <option value="all">The whole room</option>
          {reachable.map(({ id, name, status }) => <option key={id} value={id}>{name} ({statusWords[status].toLowerCase()})</option>)}
        </select>
      </label>
      <label className="grow">Message
        <textarea
          rows={1} value={text}
          onChange={(event) => { setText(event.target.value); clearProblem(); }}
          onKeyDown={(event) => event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && submit(event)}
        />
      </label>
      <Button type="submit" kind={state.approvals.length ? 'plain' : 'primary'} isBusy={isBusy}>Send message</Button>
      <p className="meta wide">
        {!target ? 'Everyone can read this, but it wakes nobody. Choose an agent to get an answer.' : target.status === 'away' ? `${target.name} is away and reads this when you prompt it.` : `This wakes ${target.name}. Enter sends, Shift+Enter starts a new line.`}
      </p>
      <Problem text={problem} />
    </form>
  );
}
