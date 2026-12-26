import { useLayoutEffect, useRef, useState } from 'react';
import type { Api } from '../../client/api.ts';
import { nameOf } from '../../client/describe.ts';
import type { RoomState } from '../../client/store.ts';
import { exactText } from '../../shared/text.ts';
import type { Approval } from '../../shared/types.ts';
import { Button, Problem, useAction } from '../ui.tsx';

/** A click aimed at something else doesn't count when a request appears under the pointer. */
const SETTLE_MS = 500;

export function Approvals({ api, state }: { api: Api; state: RoomState }) {
  // When a request leaves, the next one moves up under the pointer, so all of them wait again.
  const ids = state.approvals.map(({ id }) => id).join(' ');
  return (
    <section id="approvals" aria-label="Waiting for your approval" aria-live="polite">
      {state.approvals.map((approval) => <Card key={approval.id} ids={ids} api={api} approval={approval} name={nameOf(state, approval.agentId)} />)}
    </section>
  );
}

function Card({ ids, api, approval, name }: { ids: string; api: Api; approval: Approval; name: string }) {
  const { run, isBusy, problem } = useAction();
  const [reason, setReason] = useState('');
  const shownAt = useRef(Infinity);
  useLayoutEffect(() => void (shownAt.current = Date.now()), [ids]);
  const decide = (decision: 'approve' | 'deny', more: { always?: boolean; reason?: string } = {}) => {
    if (Date.now() - shownAt.current >= SETTLE_MS) void run(() => api.decide(approval.id, decision, more));
  };
  return (
    <article className="approval">
      <h2>{approval.command ? `${name} wants to run a command` : `${name} asks for permission`}</h2>
      <pre className="block">{approval.command ? exactText(approval.command) : approval.title}</pre>
      <dl className="facts">
        <dt>Folder</dt><dd className="path">{exactText(approval.cwd)}</dd>
        {approval.command && <><dt>Runs in</dt><dd>{approval.shell === 'cmd' ? 'Windows cmd' : "The agent's own shell"}</dd></>}
        <dt>Why you are asked</dt><dd>{approval.reason}</dd>
        {approval.note && <><dt>Note</dt><dd>{approval.note}</dd></>}
      </dl>
      <form onSubmit={(event) => { event.preventDefault(); decide('deny', reason.trim() ? { reason: reason.trim() } : {}); }}>
        <label className="deny-reason">Reason if you deny (optional)
          <input value={reason} maxLength={1000} onChange={(event) => setReason(event.target.value)} />
        </label>
        <div className="actions">
          <Button kind="primary" isBusy={isBusy} onClick={() => decide('approve')}>{approval.command ? 'Run once' : 'Allow once'}</Button>
          {approval.command && <Button isBusy={isBusy} onClick={() => decide('approve', { always: true })}>Always allow this command</Button>}
          <Button type="submit" isBusy={isBusy}>Deny</Button>
        </div>
      </form>
      <Problem text={problem} />
    </article>
  );
}
