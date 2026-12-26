import { useEffect, useState, type FormEvent } from 'react';
import type { Api, JoinSteps, Product } from '../../client/api.ts';
import { present } from '../../client/describe.ts';
import { levels, roles, type Level, type Role } from '../../shared/types.ts';
import type { RoomProps } from '../App.tsx';
import { Button, Confirm, CopyText, Field, Loading, PageHead, Problem, useAction, useLoad } from '../ui.tsx';

const OWN = 'session';
const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

export function AddAgent({ api, state }: RoomProps) {
  const { room } = state;
  const agents = present(state);
  const { value, problem, reload } = useLoad(() => api.products(), api);
  const isChecking = value?.products.some(({ isBeingChecked }) => isBeingChecked) ?? false;
  useEffect(() => {
    if (!isChecking) return;
    const timer = setInterval(reload, 5000);
    return () => clearInterval(timer);
  }, [isChecking]);
  const [choice, setChoice] = useState<string | null>(null);
  const startable = (value?.products ?? []).filter(({ isStarted }) => isStarted).sort((a, b) => Number(b.isInstalled) - Number(a.isInstalled));
  const id = choice ?? startable.find(({ isInstalled }) => isInstalled)?.id ?? OWN;
  const product = startable.find((known) => known.id === id);

  const taken = (name: string) => agents.some((agent) => agent.name.toLowerCase() === name.toLowerCase());
  const base = product?.id ?? OWN;
  let suggested = base;
  for (let count = 2; taken(suggested); count++) suggested = `${base}-${count}`;
  const [typedName, setName] = useState<string | null>(null);
  const [isTouched, setTouched] = useState(false);
  const [chosenRoles, setRoles] = useState<Role[]>([...roles]);
  const [model, setModel] = useState('');
  const [typedLevel, setLevel] = useState<Level | null>(null);
  const [isAsking, setAsking] = useState(false);
  const [steps, setSteps] = useState<JoinSteps | null>(null);
  const { run, isBusy, problem: refused } = useAction();
  const name = typedName ?? suggested;
  const isAuto = !model.trim() && (product?.models.some(({ auto }) => auto) ?? false);
  const level = typedLevel ?? product?.models.find((known) => known.id === model)?.level ?? (isAuto ? levels.findLast((known) => product?.models.some((entry) => entry.auto && entry.level === known)) : undefined) ?? 'standard';
  const wrongName = !NAME.test(name) ? 'Use 1 to 32 letters, digits, "-" and "_", starting with a letter or digit.' : taken(name) ? `This room already has an agent called "${name}".` : null;
  const back = `#/room/${room.id}/agents`;

  async function add(): Promise<void> {
    const { join } = await api.addAgent(room.id, {
      name, platform: product?.id ?? 'other', roles: chosenRoles, mode: product ? 'hub' : 'joined', level, ...(product && model.trim() && { model: model.trim() }),
    });
    if (join) setSteps(join);
    else window.location.hash = back;
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (wrongName || chosenRoles.length === 0) return;
    if (product?.control.needsConfirmation) setAsking(true);
    else void run(add);
  }

  const option = (known: Product | null) => {
    const key = known?.id ?? OWN;
    return (
      <label key={key} className="row link">
        <input type="radio" name="agent" checked={id === key} onChange={() => { setChoice(key); setName(null); setModel(''); setLevel(null); }} />
        <span className="grow">
          <strong>{known?.name ?? 'A session you open yourself'}</strong>
          <span className="quiet">{known ? (known.isInstalled ? known.control.labelText : 'Not found on this PC') : 'An IDE, a terminal agent, or anything that can run commands. Own permissions'}</span>
        </span>
      </label>
    );
  };

  if (steps) {
    return (
      <div className="form">
        <PageHead title="Connect your session" about="Use one of these ways. The agent shows as away until its first call." />
        <Join steps={steps} />
        <div className="actions form-end"><a className="button primary" href={back}>Show agents</a></div>
      </div>
    );
  }
  return (
    <form className="form" onSubmit={submit} noValidate>
      <PageHead title="Add agent" about="The hub starts agents that are installed on this PC. Any other agent can join from a session you open yourself." />
      {problem && <div className="notice"><p>{problem}</p><Button onClick={reload}>Try again</Button></div>}
      {!value && !problem && <Loading what="agents on this PC" />}
      {value && (
        <>
          <fieldset className="frame choices">
            <legend>Agent</legend>
            {[...startable.filter(({ isInstalled }) => isInstalled), null].map(option)}
            {startable.some(({ isInstalled }) => !isInstalled) && (
              <details>
                <summary>Show agents not found on this PC</summary>
                {startable.filter(({ isInstalled }) => !isInstalled).map(option)}
              </details>
            )}
          </fieldset>
          {value.problems.map(({ file, message }) => <p key={file} className="notice">The agent definition {file} can't be used. {message}</p>)}
          {product && <Control api={api} product={product} onChecked={reload} />}
          <Field label="Name" hint="Others use it to message this agent." problem={isTouched ? wrongName : null}>
            {(props) => <input {...props} required spellCheck={false} value={name} onBlur={() => setTouched(true)} onChange={(event) => { setName(event.target.value); setTouched(false); }} />}
          </Field>
          <fieldset className="checks">
            <legend>Roles</legend>
            {roles.map((role) => (
              <label key={role}>
                <input type="checkbox" checked={chosenRoles.includes(role)} onChange={(event) => setRoles(event.target.checked ? [...chosenRoles, role] : chosenRoles.filter((known) => known !== role))} /> {role}
              </label>
            ))}
            {isTouched && chosenRoles.length === 0 && <p className="problem" role="alert">Choose at least one role.</p>}
          </fieldset>
          {product && (
            <Field label="Model (optional)" hint={product.models.some(({ auto }) => auto) ? 'Empty lets the hub fit the model to each task.' : "Empty means the product's default."}>
              {(props) => <><input {...props} list="add-models" spellCheck={false} value={model} onChange={(event) => setModel(event.target.value)} /><datalist id="add-models">{product.models.map((known) => <option key={known.id} value={known.id} />)}</datalist></>}
            </Field>
          )}
          <Field label="Level" hint={isAuto ? 'The strongest model the hub may choose.' : 'Strong agents get planning and major work. Light ones get small tasks and lookups.'}>
            {(props) => <select {...props} value={level} onChange={(event) => setLevel(event.target.value as Level)}>{levels.map((known) => <option key={known}>{known}</option>)}</select>}
          </Field>
          <Problem text={refused} />
          <div className="actions form-end"><a className="button plain" href={back}>Cancel</a><Button type="submit" kind="primary" isBusy={isBusy}>Add agent</Button></div>
        </>
      )}
      {isAsking && product && (
        <Confirm
          title={`Add ${name} with its own permissions?`} confirm="Add agent" onClose={() => setAsking(false)}
          onConfirm={async () => {
            await api.confirmProduct(product.id, product.control.seen);
            await add();
          }}
        >
          <p>{product.control.meaning}</p>
          <p className="quiet">{product.control.reason}</p>
        </Confirm>
      )}
    </form>
  );
}

/** What the hub knows about its control over a product, with the evidence. */
function Control({ api, product, onChecked }: { api: Api; product: Product; onChecked(): void }) {
  const { run, isBusy, problem } = useAction();
  const { control } = product;
  return (
    <section className="stack control">
      <h2>{product.name}: {control.labelText}</h2>
      <p>{control.meaning}</p>
      <p className="quiet">{control.reason}</p>
      {product.notice && <p className="notice">{product.notice}</p>}
      {product.signIn && <p className="quiet">To sign in, run <code>{product.signIn}</code> in your own terminal.</p>}
      {control.check && (
        <details>
          <summary>Show check results</summary>
          <ul>{control.check.steps.map((step) => <li key={step.id}><strong>{step.title}:</strong> {step.status.replace('_', ' ')}. {step.reason}</li>)}</ul>
          <p className="quiet">{control.evidenceNote}</p>
        </details>
      )}
      {product.isInstalled && (
        <div className="actions">
          <Button isBusy={isBusy || product.isBeingChecked} onClick={() => !product.isBeingChecked && void run(() => api.checkProduct(product.id).then(onChecked))}>
            {product.isBeingChecked ? 'Checking' : `Check ${product.name}`}
          </Button>
          <span className="quiet" role="status">{product.isBeingChecked ? 'This takes a few minutes.' : 'Uses a few turns of your account.'}</span>
        </div>
      )}
      <Problem text={problem ?? product.checkProblem} />
    </section>
  );
}

export function Join({ steps }: { steps: JoinSteps }) {
  return (
    <div className="stack">
      <h2>An app with MCP settings</h2>
      <p>Add a local (stdio) server. Most apps accept this:</p>
      <CopyText label="MCP settings" text={steps.settings} />
      <h2>Claude Code or Codex</h2>
      {steps.addCommands.map(({ product, command }) => <div key={product}><p>{product}, in PowerShell:</p><CopyText label={`the command for ${product}`} text={command} /></div>)}
      <p>Then tell the agent:</p>
      <CopyText label="the instruction" text={steps.instruction} />
      <h2>An agent that can only run commands</h2>
      <p>Tell it:</p>
      <CopyText label="the instruction for commands" text={steps.commandInstruction} />
      <p className="quiet">The file <span className="path">{steps.sessionFile}</span> holds this session's key. Don't share it. The hub controls only what goes through it, not what the session does by itself.</p>
    </div>
  );
}
