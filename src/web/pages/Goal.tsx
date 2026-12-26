import { useState, type FormEvent } from 'react';
import { roles } from '../../shared/types.ts';
import type { RoomProps } from '../App.tsx';
import { Button, Field, PageHead, Problem, useAction, useDraft } from '../ui.tsx';

/** Sets the goal and gives it to a planner, or only adds a task when opened as goal/task. */
export function Goal({ api, state, rest }: RoomProps) {
  const isTask = rest[0] === 'task';
  const { room, agents } = state;
  const [text, setText, clear] = useDraft(`${isTask ? 'task' : 'goal'}-${room.id}`);
  const [isTouched, setTouched] = useState(false);
  const { run, isBusy, problem } = useAction();
  const missing = roles.filter((role) => !agents.some((agent) => agent.status !== 'stopped' && agent.roles.includes(role)));
  const back = `#/room/${room.id}${isTask ? '/tasks' : ''}`;

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (!text.trim()) return document.querySelector<HTMLTextAreaElement>('.form textarea')?.focus();
    void run(async () => {
      const [line = ''] = text.trim().split('\n');
      const task = { title: line.length > 80 ? `${line.slice(0, 77)}...` : line, detail: text.trim() };
      if (!isTask) {
        await api.start(room.id);
        await api.setGoal(room.id, text.trim());
        if (room.pausedReason !== null) await api.resumeRoom(room.id);
      }
      await api.addTask(room.id, task);
      clear();
      window.location.hash = back;
    });
  }
  return (
    <form className="form" onSubmit={submit} noValidate>
      <PageHead
        title={isTask ? 'Add task' : 'Set goal'}
        about={isTask ? 'A planner gets the task first, then a builder, a reviewer and a tester.' : 'Agents start on it at once, on a branch of their own.'}
      />
      <Field label={isTask ? 'What to do' : 'Goal'} hint="The first line becomes the title." problem={isTouched && !text.trim() ? 'Say what the agents should do.' : null}>
        {(props) => (
          <textarea {...props} required rows={8} value={text} onBlur={() => setTouched(true)}
            onChange={(event) => { setText(event.target.value); setTouched(false); }} />
        )}
      </Field>
      {missing.length > 0 && (
        <p className="notice">No agent is a {missing.join(' or ')} yet, so the task will wait there. <a href={`#/room/${room.id}/add-agent`}>Add agent</a></p>
      )}
      <Problem text={problem} />
      <div className="actions form-end"><a className="button plain" href={back}>Cancel</a><Button type="submit" kind="primary" isBusy={isBusy}>{isTask ? 'Add task' : 'Start work'}</Button></div>
    </form>
  );
}
