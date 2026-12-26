import { useEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import type { Api, Run } from '../../client/api.ts';
import { clock, nameOf, runStatus } from '../../client/describe.ts';
import { exactText } from '../../shared/text.ts';
import type { RoomProps } from '../App.tsx';
import { Button, Empty, PageHead, Problem, useAction } from '../ui.tsx';

export function Commands({ api, state, rest }: RoomProps) {
  const { room, runs } = state;
  const chosen = runs.find(({ id }) => id === rest[0]);
  const shown = chosen ?? runs.find(({ status }) => status === 'running') ?? runs[0];
  return (
    <>
      <PageHead title="Commands" about="Every command agents run in the project. You can type into a running one." />
      <div className={`split ${chosen ? 'chosen' : ''}`}>
        {runs.length === 0 ? (
          <div className="frame"><Empty title="No commands yet" action={<a className="button primary" href={`#/room/${room.id}/goal`}>Set goal</a>}>When an agent runs a test or a build, its output shows here live.</Empty></div>
        ) : (
          <>
            <nav className="frame runs" aria-label="Commands">
              {runs.map((run) => (
                <a key={run.id} className="row link" href={`#/room/${room.id}/commands/${run.id}`} aria-current={run.id === shown?.id ? 'true' : undefined}>
                  <span className="grow"><code>{exactText(run.command)}</code><span className="quiet">{nameOf(state, run.agentId)}, {runStatus(run).toLowerCase()}</span></span>
                  <time className="meta">{clock(run.createdAt)}</time>
                </a>
              ))}
            </nav>
            {shown && <RunPanel key={shown.id} api={api} run={shown} name={nameOf(state, shown.agentId)} back={`#/room/${room.id}/commands`} />}
          </>
        )}
      </div>
    </>
  );
}

function RunPanel({ api, run, name, back }: { api: Api; run: Run; name: string; back: string }) {
  const { run: act, isBusy, problem } = useAction();
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <section className="frame run" aria-label="Output">
      <header>
        <a className="narrow-only" href={back}>Show all commands</a>
        <pre>{exactText(run.command)}</pre>
        <div className="actions">
          <span className="grow quiet" role="status">{name}, {runStatus(run).toLowerCase()}{run.outputTruncated && '. The output was too long, so the rest is not kept'}</span>
          {run.status === 'running' && <Button kind="danger" isBusy={isBusy} onClick={() => void act(() => api.stopRun(run.id))}>Stop command</Button>}
        </div>
        <Problem text={problem ?? failed} />
      </header>
      {run.status === 'awaiting_approval' ? <p className="pad">It has not started. <a href={back.replace(/\/commands$/, '')}>Open approvals</a></p>
        : run.status === 'denied' ? <p className="pad">You denied this command, so it never ran.</p>
          : <Output api={api} run={run} onProblem={setFailed} />}
    </section>
  );
}

/** At most this much of a long output is loaded; the start is rarely what matters. */
const LOAD_BYTES = 1024 * 1024;

function Output({ api, run, onProblem }: { api: Api; run: Run; onProblem(text: string | null): void }) {
  const box = useRef<HTMLDivElement>(null);
  const latest = useRef(run);
  latest.current = run;
  const wake = useRef(() => {});

  useEffect(() => {
    const style = getComputedStyle(document.documentElement);
    const colour = (name: string) => style.getPropertyValue(name).trim();
    const terminal = new Terminal({
      fontFamily: 'Cascadia Mono, Consolas, monospace', fontSize: 14, scrollback: 5000, screenReaderMode: true,
      theme: { background: colour('--terminal'), foreground: colour('--terminal-text'), cursor: colour('--terminal-text') },
      // Links in output could lead anywhere, so they stay text.
      linkHandler: { activate: () => {} },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(box.current!);
    // Output can ask the terminal questions. Answers would reach the command as if the owner had typed them.
    const ignore = () => true;
    for (const id of [{ final: 'c' }, { prefix: '>', final: 'c' }, { prefix: '=', final: 'c' }, { final: 'n' }, { prefix: '?', final: 'n' }, { intermediates: '$', final: 'p' }, { prefix: '?', intermediates: '$', final: 'p' }, { prefix: '>', final: 'q' }, { final: 't' }]) {
      terminal.parser.registerCsiHandler(id, ignore);
    }
    for (const id of [4, 10, 11, 12]) terminal.parser.registerOscHandler(id, ignore);
    terminal.parser.registerDcsHandler({ intermediates: '$', final: 'q' }, ignore);

    let isOpen = true;
    let next = Math.max(0, latest.current.outputBytes - LOAD_BYTES);
    let isReading = false;
    // One part at a time, and the next only after it is drawn, so endless output can't freeze the page.
    async function read(): Promise<void> {
      if (isReading) return;
      isReading = true;
      try {
        while (isOpen && next < latest.current.outputBytes) {
          const part = await api.runOutput(run.id, next);
          if (!isOpen) return;
          onProblem(null);
          if (part.next <= next) break;
          next = part.next;
          await new Promise<void>((resolve) => terminal.write(part.text, resolve));
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
      } catch (error) {
        if (isOpen) onProblem((error as Error).message);
      } finally {
        isReading = false;
      }
    }
    wake.current = () => void read();

    const typed = terminal.onData((text) => {
      if (latest.current.status === 'running') api.typeInto(run.id, text).catch((error: Error) => onProblem(error.message));
    });
    let timer: ReturnType<typeof setTimeout>;
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        fit.fit();
        if (latest.current.status === 'running') api.resizeRun(run.id, terminal.cols, terminal.rows).catch(() => {});
      }, 100);
    });
    observer.observe(box.current!);
    void read();
    return () => {
      isOpen = false;
      clearTimeout(timer);
      observer.disconnect();
      typed.dispose();
      terminal.dispose();
    };
  }, [run.id]);
  useEffect(() => wake.current(), [run.outputBytes]);
  return (
    <>
      <div className="terminal" ref={box} />
      {run.status === 'running' && <p className="meta pad">Click the output to type. Ctrl+C asks the command to stop. Tab goes to the command, so use Shift+Tab to leave.</p>}
    </>
  );
}
