import { useState } from 'react';
import { isOpenTask, nameOf, taskWords } from '../../client/describe.ts';
import { sizes, type Task } from '../../shared/types.ts';
import type { RoomProps } from '../App.tsx';
import { Button, Confirm, Loading, Overlay, PageHead, Problem, useAction, useLoad } from '../ui.tsx';

const stages: { title: string; statuses: Task['status'][] }[] = [
  { title: 'Plan', statuses: ['open', 'planning'] },
  { title: 'Build', statuses: ['ready', 'in_progress'] },
  { title: 'Review', statuses: ['review'] },
  { title: 'Test', statuses: ['testing'] },
  { title: 'Blocked', statuses: ['blocked'] },
  { title: 'Done', statuses: ['done', 'cancelled'] },
];

export function Tasks({ api, state, rest }: RoomProps) {
  const { room, tasks } = state;
  const [isMerging, setMerging] = useState(false);
  const [merged, setMerged] = useState<string | null>(null);
  const home = `#/room/${room.id}/tasks`;
  const open = tasks.find(({ id }) => id === rest[0]);
  const ready = tasks.filter((task) => task.status === 'done' && task.mergedAt === null);
  const unfinished = tasks.filter(isOpenTask);
  const rates = sizes.flatMap((size) => {
    const done = tasks.filter((task) => task.status === 'done' && task.size === size);
    return done.length ? [`${size} ${done.filter(({ sendBacks }) => sendBacks === 0).length} of ${done.length}`] : [];
  });
  return (
    <>
      <PageHead title="Tasks" about={<>Agents move tasks from plan to done.{rates.length > 0 && ` Passed the first time: ${rates.join(', ')}.`}</>}>
        <a className="button plain" href={`#/room/${room.id}/goal/task`}>Add task</a>
        {ready.length > 0 && <Button kind="primary" onClick={() => setMerging(true)}>Merge finished work</Button>}
      </PageHead>
      {merged && <p className="notice" role="status">{merged}</p>}
      <div className="board" role="region" aria-label="Tasks by stage" tabIndex={0}>
        {stages.map(({ title, statuses }) => {
          const cards = tasks.filter(({ status }) => statuses.includes(status));
          return (
            <section key={title} className="column" aria-label={title}>
              <h2>{title} <span className="quiet">{cards.length}</span></h2>
              {title === 'Plan' && cards.length === 0 && <a className="card link quiet" href={`#/room/${room.id}/goal/task`}>Add task</a>}
              {cards.map((task) => {
                const who = task.holderId ?? task.assignedTo;
                return (
                  <a key={task.id} className="card link" href={`${home}/${task.id}`}>
                    <strong>{task.title}</strong>
                    <span className="quiet">{taskWords[task.status]}{isOpenTask(task) && `, ${who ? nameOf(state, who) : 'nobody yet'}`}</span>
                    <span className="meta">{task.size ?? 'Size not set'}{task.sendBacks > 0 && `, sent back ${task.sendBacks} ${task.sendBacks === 1 ? 'time' : 'times'}`}</span>
                  </a>
                );
              })}
            </section>
          );
        })}
      </div>
      {open && <TaskPanel key={open.id} api={api} state={state} task={open} onClose={() => void (window.location.hash = home)} />}
      {isMerging && (
        <Confirm
          title={`Merge ${ready.length} finished ${ready.length === 1 ? 'task' : 'tasks'} into your branch?`} confirm="Merge work" isDanger={false} onClose={() => setMerging(false)}
          onConfirm={async () => {
            const result = await api.merge(room.id, unfinished.length > 0);
            if (!result.ok) throw new Error(result.reason ?? 'Nothing was merged.');
            setMerged(`Merged${result.commit ? ` as ${result.commit.slice(0, 10)}` : ''}. Your branch has the work now.`);
          }}
        >
          <ul>{ready.map(({ id, title }) => <li key={id}>{title}</li>)}</ul>
          {unfinished.length > 0 && <p>These tasks are unfinished. What is saved of them is merged too: {unfinished.map(({ title }) => title).join(', ')}.</p>}
        </Confirm>
      )}
    </>
  );
}

function TaskPanel({ api, state, task, onClose }: Pick<RoomProps, 'api' | 'state'> & { task: Task; onClose(): void }) {
  const { run, isBusy, problem } = useAction();
  const [isDiffOpen, setDiffOpen] = useState(false);
  const candidates = state.agents.filter(({ status }) => status !== 'stopped');
  const [agentId, setAgentId] = useState(task.assignedTo ?? candidates[0]?.id ?? '');
  const canAssign = ['open', 'ready', 'review', 'testing'].includes(task.status) && task.holderId === null && candidates.length > 0;
  return (
    <Overlay title={task.title} kind="side" onClose={onClose}>
      <dl className="facts">
        <dt>Stage</dt><dd>{taskWords[task.status]}</dd>
        <dt>Size</dt><dd>{task.size ?? 'Not set. The planner decides.'}</dd>
        {isOpenTask(task) && <><dt>Agent</dt><dd>{nameOf(state, task.holderId ?? task.assignedTo)}{task.assignReason && `. ${task.assignReason}`}</dd></>}
        {task.blockedReason && <><dt>Blocked</dt><dd>{task.blockedReason}</dd></>}
        {task.plannerId && <><dt>Planned by</dt><dd>{nameOf(state, task.plannerId)}</dd></>}
        {task.builderId && <><dt>Built by</dt><dd>{nameOf(state, task.builderId)}</dd></>}
      </dl>
      {canAssign && (
        <form className="inline-form" onSubmit={(event) => { event.preventDefault(); void run(() => api.assign(task.id, agentId)); }}>
          <label>Agent for the next stage
            <select value={agentId} onChange={(event) => setAgentId(event.target.value)}>
              {candidates.map((agent) => <option key={agent.id} value={agent.id}>{agent.name} ({agent.roles.join(', ')})</option>)}
            </select>
          </label>
          <Button type="submit" isBusy={isBusy}>Assign task</Button>
        </form>
      )}
      {task.status === 'blocked' && <Button kind="primary" isBusy={isBusy} onClick={() => void run(() => api.reopen(task.id))}>Reopen task</Button>}
      <Problem text={problem} />
      {([['Detail', task.detail], ['Plan', task.plan], ['Summary', task.summary], ['Notes from the check', task.notes]] as const).map(([title, text]) => text && (
        <section key={title}><h3>{title}</h3><p className="text">{text}</p></section>
      ))}
      <Button aria-expanded={isDiffOpen} onClick={() => setDiffOpen(!isDiffOpen)}>{isDiffOpen ? 'Hide changes' : 'Show changes'}</Button>
      {isDiffOpen && <Diff api={api} task={task} />}
    </Overlay>
  );
}

function Diff({ api, task }: Pick<RoomProps, 'api'> & { task: Task }) {
  const { value, problem } = useLoad(() => api.diff(task.id), `${task.id} ${task.commit}`);
  if (problem) return <Problem text={problem} />;
  if (!value) return <Loading what="changes" rows={3} />;
  if (value.commits.length === 0) return <p className="quiet">Nothing is saved for this task yet.</p>;
  return (
    <pre className="block diff" tabIndex={0} aria-label="Changes">
      {value.text.split('\n').map((line, index) => (
        <span key={index} className={/^\+(?!\+\+)/.test(line) ? 'added' : /^-(?!--)/.test(line) ? 'removed' : ''}>{line}{'\n'}</span>
      ))}
      {value.cut && 'The rest is left out, because it is too long.'}
    </pre>
  );
}
