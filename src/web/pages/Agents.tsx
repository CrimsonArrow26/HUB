import { useState } from 'react';
import { duration, present, statusWords, usageLines } from '../../client/describe.ts';
import { AUTO_MODEL, levels, type Agent, type Level } from '../../shared/types.ts';
import type { JoinSteps, Product } from '../../client/api.ts';
import type { RoomProps } from '../App.tsx';
import { Button, Confirm, Empty, Field, Overlay, PageHead, Problem, useAction, useLoad, useNow } from '../ui.tsx';
import { Join } from './AddAgent.tsx';

export function Agents({ api, state }: RoomProps) {
  const { room } = state;
  const agents = present(state);
  const { value } = useLoad(() => api.products(), agents.map(({ id, status }) => id + status).join());
  const [open, setOpen] = useState<string | null>(null);
  const now = useNow();
  const shown = agents.find(({ id }) => id === open);
  const labelOf = (agent: Agent) => (agent.mode === 'joined' ? 'Own permissions' : (value?.products.find(({ id }) => id === agent.platform)?.control.labelText ?? 'Not checked'));
  return (
    <>
      <PageHead title="Agents" about="Who works in this room, what the hub can control, and how much of each account is used.">
        <a className="button primary" href={`#/room/${room.id}/add-agent`}>Add agent</a>
      </PageHead>
      <div className="frame">
        {agents.length === 0 && (
          <Empty title="No agents yet" action={<a className="button primary" href={`#/room/${room.id}/add-agent`}>Add agent</a>}>Add agents from any company. A second one lets work be reviewed by someone other than its builder.</Empty>
        )}
        {agents.map((agent) => (
          <div key={agent.id} className="row agent">
            <div>
              <strong>{agent.name}</strong>
              <span className={`status ${agent.status}`}>{statusWords[agent.status]}</span>
              {agent.statusReason && <span className="quiet">{agent.statusReason}</span>}
              {agent.limitedUntil !== null && <span className="quiet">Usage limit reached. Free again in {duration(agent.limitedUntil - now)}</span>}
            </div>
            <div className="quiet">
              <span>{agent.platform}, {agent.model ?? 'default model'}{agent.effort && `, effort ${agent.effort}`}</span>
              <span>{agent.roles.join(', ')}. Level: {agent.level}</span>
              <span>{labelOf(agent)}</span>
            </div>
            <ul className="quiet plain-list">
              {usageLines(state.usage.find(({ agentId }) => agentId === agent.id), now).map((line) => <li key={line}>{line}</li>)}
            </ul>
            <Button aria-label={`Change ${agent.name}`} onClick={() => setOpen(agent.id)}>Change</Button>
          </div>
        ))}
      </div>
      {shown && <AgentPanel key={shown.id} api={api} agent={shown} models={value?.products.find(({ id }) => id === shown.platform)?.models ?? []} onClose={() => setOpen(null)} />}
    </>
  );
}

type PanelProps = Pick<RoomProps, 'api'> & { agent: Agent; models: Product['models']; onClose(): void };
function AgentPanel({ api, agent, models, onClose }: PanelProps) {
  const [model, setModel] = useState(agent.model ?? '');
  const [effort, setEffort] = useState(agent.effort ?? '');
  const [level, setLevel] = useState<Level>(agent.level);
  const [isStopping, setStopping] = useState(false);
  const [isRemoving, setRemoving] = useState(false);
  const [steps, setSteps] = useState<JoinSteps | null>(null);
  const saving = useAction();
  const work = useAction();
  const isJoined = agent.mode === 'joined';
  const canResume = ['paused', 'failed', 'stopped'].includes(agent.status);
  if (isStopping) {
    return (
      <Confirm
        title={`${isJoined ? 'Disconnect' : 'Stop'} ${agent.name}?`} confirm={isJoined ? 'Disconnect session' : 'Stop agent'} onClose={() => setStopping(false)}
        onConfirm={() => (isJoined ? api.disconnectAgent(agent.id) : api.stopAgent(agent.id))}
      >
        <p>Its turn ends now. Unfinished work is saved, and its tasks go to other agents.{isJoined && ' Its setup stops working.'}</p>
      </Confirm>
    );
  }
  if (isRemoving) {
    return (
      <Confirm title={`Remove ${agent.name}?`} confirm="Remove agent" onClose={() => setRemoving(false)} onConfirm={() => api.removeAgent(agent.id)}>
        <p>It leaves this room for good, and its name is free again. Its messages and saved work stay.</p>
      </Confirm>
    );
  }
  return (
    <Overlay title={agent.name} kind="side" onClose={onClose}>
      <form className="stack" onSubmit={(event) => {
        event.preventDefault();
        void saving.run(() => api.changeAgent(agent.id, { model: model.trim() || null, effort: effort.trim() || null, level })).then((isDone) => isDone && onClose());
      }}>
        {!isJoined && (
          <>
            <Field label="Model" hint={'"auto" fits the model to each task. Empty means the product\'s default. It applies from the next turn.'}>
              {(props) => (
                <>
                  <input {...props} list="models" spellCheck={false} value={model} onChange={(event) => {
                    setModel(event.target.value);
                    const isAuto = event.target.value.trim() === AUTO_MODEL;
                    const known = isAuto ? models.filter(({ auto }) => auto).toSorted((a, b) => levels.indexOf(b.level) - levels.indexOf(a.level))[0] : models.find(({ id }) => id === event.target.value);
                    if (known) setLevel(known.level);
                  }} />
                  <datalist id="models">{models.some(({ auto }) => auto) && <option value={AUTO_MODEL} />}{models.map(({ id }) => <option key={id} value={id} />)}</datalist>
                </>
              )}
            </Field>
            <Field label="Effort" hint={'One word the product knows, such as "high". "auto" follows the size of the task.'}>
              {(props) => <input {...props} spellCheck={false} value={effort} onChange={(event) => setEffort(event.target.value)} />}
            </Field>
          </>
        )}
        <Field label="Level" hint={model.trim() === AUTO_MODEL ? 'The strongest model the hub may choose.' : 'Strong agents get planning and major work. Light ones get small tasks and lookups.'}>
          {(props) => <select {...props} value={level} onChange={(event) => setLevel(event.target.value as Level)}>{levels.map((known) => <option key={known}>{known}</option>)}</select>}
        </Field>
        <Problem text={saving.problem} />
        <Button type="submit" kind="primary" isBusy={saving.isBusy}>Save changes</Button>
      </form>
      <section className="stack">
        <h3>Work</h3>
        <div className="actions">
          {canResume ? <Button isBusy={work.isBusy} onClick={() => void work.run(() => api.resumeAgent(agent.id))}>Resume agent</Button>
            : <Button isBusy={work.isBusy} onClick={() => void work.run(() => api.pauseAgent(agent.id))}>Pause agent</Button>}
          {isJoined && <Button isBusy={work.isBusy} onClick={() => void work.run(async () => setSteps(await api.connectAgent(agent.id)))}>Show new setup steps</Button>}
          {agent.status !== 'stopped' ? <Button kind="danger" onClick={() => setStopping(true)}>{isJoined ? 'Disconnect session' : 'Stop agent'}</Button>
            : <Button kind="danger" onClick={() => setRemoving(true)}>Remove agent</Button>}
        </div>
        <Problem text={work.problem} />
      </section>
      {steps && <><p className="notice">Setup you used before no longer works.</p><Join steps={steps} /></>}
    </Overlay>
  );
}
