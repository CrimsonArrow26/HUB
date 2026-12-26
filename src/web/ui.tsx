import { Component, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { X, type LucideIcon } from 'lucide-react';

/** Runs what a button does and says what went wrong. */
export function useAction() {
  const [isBusy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  async function run(action: () => Promise<unknown>): Promise<boolean> {
    if (isBusy) return false;
    setBusy(true);
    setProblem(null);
    try {
      await action();
      return true;
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setBusy(false);
    }
  }
  return { run, isBusy, problem, clear: () => setProblem(null) };
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { kind?: 'primary' | 'plain' | 'danger'; isBusy?: boolean };
/** A busy button keeps its size and can still be focused. */
export function Button({ kind = 'plain', isBusy = false, children, className = '', ...rest }: ButtonProps) {
  return (
    <button type="button" className={`button ${kind} ${className}`} aria-busy={isBusy} {...rest}>
      {children}
    </button>
  );
}

export function IconButton({ label, icon: Icon, onClick }: { label: string; icon: LucideIcon; onClick(): void }) {
  return (
    <span className="tip">
      <button type="button" className="icon-button" aria-label={label} onClick={onClick}><Icon size={18} aria-hidden /></button>
      <span className="tip-text" aria-hidden>{label}</span>
    </span>
  );
}

export function Problem({ text }: { text: string | null }) {
  return <p className="problem" role="alert" hidden={text === null}>{text}</p>;
}

type FieldProps = { label: string; hint?: string; problem?: string | null; children(props: { id: string; 'aria-describedby': string; 'aria-invalid': boolean }): ReactNode };
export function Field({ label, hint, problem = null, children }: FieldProps) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children({ id, 'aria-describedby': `${id}-about`, 'aria-invalid': problem !== null })}
      <p id={`${id}-about`} className={problem ? 'problem' : 'meta'} role={problem ? 'alert' : undefined}>{problem ?? hint}</p>
    </div>
  );
}

type OverlayProps = { title: string; kind: 'side' | 'confirm'; onClose(): void; children: ReactNode };
/** The browser keeps focus inside and gives it back when this closes. */
export function Overlay({ title, kind, onClose, children }: OverlayProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const dialog = ref.current!;
    const before = document.activeElement as HTMLElement | null;
    dialog.showModal();
    return () => {
      dialog.close();
      before?.focus?.();
    };
  }, []);
  return (
    <dialog
      ref={ref} className={`overlay ${kind}`} aria-labelledby={id}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onMouseDown={(event) => event.target === ref.current && kind === 'side' && onClose()}
    >
      <div className="overlay-body">
        <header className="overlay-head">
          <h2 id={id}>{title}</h2>
          {kind === 'side' && <IconButton label="Close" icon={X} onClick={onClose} />}
        </header>
        {children}
      </div>
    </dialog>
  );
}

type ConfirmProps = { title: string; confirm: string; isDanger?: boolean; onConfirm(): Promise<unknown>; onClose(): void; children?: ReactNode };
export function Confirm({ title, confirm, isDanger = true, onConfirm, onClose, children }: ConfirmProps) {
  const { run, isBusy, problem } = useAction();
  return (
    <Overlay title={title} kind="confirm" onClose={onClose}>
      {children}
      <Problem text={problem} />
      <div className="actions end">
        <Button autoFocus onClick={onClose}>Cancel</Button>
        <Button kind={isDanger ? 'danger' : 'primary'} isBusy={isBusy} onClick={async () => (await run(onConfirm)) && onClose()}>{confirm}</Button>
      </div>
    </Overlay>
  );
}

/** Keeps a fault in one page from emptying the whole screen. */
export class Guard extends Component<{ children: ReactNode }, { fault: Error | null }> {
  override state = { fault: null as Error | null };
  static getDerivedStateFromError(fault: Error) {
    return { fault };
  }
  override render() {
    if (!this.state.fault) return this.props.children;
    return (
      <Empty title="This page stopped working" action={<Button kind="primary" onClick={() => window.location.reload()}>Reload page</Button>}>
        The hub and the agents are not affected. Details: {this.state.fault.message}
      </Empty>
    );
  }
}

export function PageHead({ title, about, children }: { title: string; about: ReactNode; children?: ReactNode }) {
  return (
    <header className="page-head">
      <div>
        <h1>{title}</h1>
        <p className="quiet prose">{about}</p>
      </div>
      {children && <div className="actions">{children}</div>}
    </header>
  );
}

export function Empty({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <h2>{title}</h2>
      <p className="quiet prose">{children}</p>
      {action}
    </div>
  );
}

/** Stands in for a list that is loading. */
export function Loading({ rows = 4, what }: { rows?: number; what: string }) {
  return (
    <div className="frame" role="status" aria-label={`Loading ${what}`}>
      {Array.from({ length: rows }, (_, index) => <div key={index} className="bone"><span /><span /></div>)}
    </div>
  );
}

/** Kept until the form is sent, so closing the tab loses nothing. */
export function useDraft(key: string, initial = ''): [string, (text: string) => void, () => void] {
  const name = `draft:${key}`;
  const [text, setText] = useState(() => localStorage.getItem(name) ?? initial);
  return [
    text,
    (next) => {
      setText(next);
      if (next) localStorage.setItem(name, next);
      else localStorage.removeItem(name);
    },
    () => {
      setText('');
      localStorage.removeItem(name);
    },
  ];
}

export function useNow(everyMs = 15_000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

/** Loads something once, and again when `key` changes. */
export function useLoad<T>(load: () => Promise<T>, key: unknown) {
  const [state, setState] = useState<{ value: T | null; problem: string | null }>({ value: null, problem: null });
  const [round, setRound] = useState(0);
  useEffect(() => {
    let isCurrent = true;
    load().then(
      (value) => isCurrent && setState({ value, problem: null }),
      (error: Error) => isCurrent && setState((before) => ({ value: before.value, problem: error.message })),
    );
    return () => void (isCurrent = false);
  }, [key, round]);
  return { ...state, reload: () => setRound((count) => count + 1) };
}

export function CopyText({ text, label }: { text: string; label: string }) {
  const [isCopied, setCopied] = useState(false);
  return (
    <div className="copy">
      <pre>{text}</pre>
      <Button
        aria-label={`Copy ${label}`}
        onClick={() => void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        })}
      >
        <span aria-live="polite">{isCopied ? 'Copied' : 'Copy'}</span>
      </Button>
    </div>
  );
}
