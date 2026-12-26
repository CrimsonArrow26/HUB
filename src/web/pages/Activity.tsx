import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { clock, currentStep, nameOf, statusWords, waitingCount } from '../../client/describe.ts';
import { agentColour } from '../../client/rich.ts';
import { turnBlocks } from '../../client/turns.ts';
import type { RoomProps } from '../App.tsx';
import { Button, Empty, PageHead, Problem, useAction, useDraft } from '../ui.tsx';
import { Blocks, Rich } from '../Rich.tsx';
import { Approvals } from './Approvals.tsx';

export function Activity({ api, state }: RoomProps) {
  const { room, agents, messages } = state;
  const working = agents.filter(({ status }) => status === 'working');
  const shown = messages.filter(({ from, to }) => from !== 'hub' || to === 'user' || to === 'all');
  const waits = waitingCount(state);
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
    if (waits) document.getElementById('approvals')?.scrollIntoView();
    else window.scrollTo(0, document.documentElement.scrollHeight);
  }, [shown.at(-1)?.id, waits]);

  return (
    <>
      <PageHead title="Activity" about={room.goal ? <><strong>Goal:</strong> <span className="goal">{room.goal}</span></> : 'What agents say to you and to each other.'}>
        <a className={`button ${room.goal ? 'plain' : 'primary'}`} href={`#/room/${room.id}/goal`}>Set goal</a>
      </PageHead>
      {working.length > 0 && (
        <section className={`panes ${working.length > 1 ? 'many' : ''}`} aria-label="Working now">
          {working.map((agent) => {
            const task = state.tasks.find(({ holderId }) => holderId === agent.id);
            const blocks = turnBlocks(state.output, agent.id);
            return (
              <article key={agent.id} className="pane">
                <h2><span className={`agent-${agentColour(agents, agent.id)}`}>{agent.name}</span> <span className="quiet">{task ? task.title : 'Working'}</span></h2>
                <details>
                  <summary><span className="quiet">{currentStep(state, agent.id) ?? 'Starting'}</span></summary>
                  <div className="live">{blocks.length ? <Blocks blocks={blocks.slice(-12)} /> : <p className="quiet">Nothing written yet.</p>}</div>
                </details>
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
          <li key={message.id} className={message.from === 'hub' ? 'quiet' : message.from === 'user' ? 'yours' : ''}>
            <header>
              <strong className={`agent-${agentColour(agents, message.from)}`}>{nameOf(state, message.from)}</strong>
              {message.from !== 'hub' && message.to !== 'all' && <span className="quiet"> to {nameOf(state, message.to)}</span>}
              <time className="meta" dateTime={new Date(message.createdAt).toISOString()}>{clock(message.createdAt)}</time>
            </header>
            {message.from === 'hub' ? <p className="text">{message.text}</p> : <Rich text={message.text} />}
          </li>
        ))}
      </ol>
      <Approvals api={api} state={state} />
      <div className={`dock ${waits ? 'still' : ''}`}>
        <Composer api={api} state={state} />
      </div>
    </>
  );
}

function Composer({ api, state }: Pick<RoomProps, 'api' | 'state'>) {
  const { room, agents } = state;
  const [text, setText, clear] = useDraft(`message-${room.id}`);
  const [to, setTo] = useState('one');
  const { run, isBusy, problem, clear: clearProblem } = useAction();
  const reachable = agents.filter(({ status }) => status !== 'stopped');
  const target = reachable.find(({ id }) => id === to);

  const isAnswered = agents.some(({ mode, status }) => mode === 'hub' && status !== 'stopped');
  const hint = target?.mode === 'joined' ? `${target.name} is a session you opened, so it reads this when you prompt it.`
    : !isAnswered ? 'Nobody can answer yet. Add an agent first.'
    : `${target ? `${target.name} answers` : to === 'all' ? 'Every agent answers' : 'One agent answers, and the others can read it'}. Enter sends, Shift+Enter starts a new line.`;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (text.trim()) void run(() => api.send(room.id, target?.name ?? 'all', text.trim(), to === 'all' ? 'all' : 'one').then(clear));
  }
  return (
    <form className="composer" onSubmit={submit}>
      <label className="to">Send to
        <select value={target || to === 'all' ? to : 'one'} onChange={(event) => setTo(event.target.value)}>
          <option value="one">The best free agent</option>
          <option value="all">Every agent</option>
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
      <Button type="submit" kind={waitingCount(state) ? 'plain' : 'primary'} isBusy={isBusy}>Send message</Button>
      <p className="meta wide">
        {hint}
      </p>
      <Problem text={problem} />
    </form>
  );
}
