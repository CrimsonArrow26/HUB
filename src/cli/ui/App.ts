import { useEffect, useRef, useState } from 'react';
import { Box, Static, Text, useApp, useInput, useStdout, useWindowSize } from 'ink';
import type { Api, Product } from '../../client/api.ts';
import { nameOf, undecided, waitingCount } from '../../client/describe.ts';
import type { RoomClient, RoomState } from '../../client/store.ts';
import { InputError, runInput, type Result, type View } from '../commands.ts';
import { suggest } from '../suggest.ts';
import { Approval, approvalParts, Question, type Answer } from './Approval.ts';
import { Dashboard, type Detail } from './Dashboard.ts';
import { createFeed, localItem, timeOf, type FeedItem } from './feed.ts';
import { turnLines } from '../../client/turns.ts';
import { h } from './h.ts';
import { Input } from './Input.ts';
import { Panes } from './Panes.ts';
import { RunView } from './RunView.ts';
import { StatusLine } from './StatusLine.ts';

type Props = { api: Api; client: RoomClient; welcome: string[]; openLink(url: string, asWindow?: boolean): void; asDashboard?: boolean };

export function App({ api, client, welcome, openLink, asDashboard = false }: Props) {
  const { exit } = useApp();
  const { write } = useStdout();
  const { columns, rows } = useWindowSize();
  const [state, setState] = useState<RoomState | null>(client.state());
  const [items, setItems] = useState<FeedItem[]>(() => welcome.map(localItem));
  const [value, setValue] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  /** Where Esc leads back to. */
  const [home, setHome] = useState<View>({ kind: asDashboard ? 'dashboard' : 'feed' });
  const [view, setView] = useState<View>(home);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [ask, setAsk] = useState<Result['ask'] | null>(null);
  /** Approvals answered here, hidden until the hub confirms. */
  const [answered, setAnswered] = useState<string[]>([]);
  const [closedFor, setClosedFor] = useState<string | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const feed = useRef<ReturnType<typeof createFeed> | null>(null);
  const isBusy = useRef(false);

  const print = (...added: FeedItem[]) => added.length > 0 && setItems((known) => [...known, ...added]);

  useEffect(() => {
    const update = () => {
      const now = client.state();
      if (now && !feed.current) {
        feed.current = createFeed(now);
        print(...feed.current.start());
      }
      setState(now);
    };
    const stopUpdates = client.subscribe(update);
    const stopEvents = client.onEvent((event) => {
      const now = client.state()!;
      if (!feed.current) return;
      const item = feed.current.add(now, event);
      if (item) print(item);
    });
    update();
    return () => {
      stopUpdates();
      stopEvents();
    };
  }, [client]);

  const needsProducts = /^\/(add|check)\s/i.test(value);
  useEffect(() => {
    // Without them the list stays empty, and sending the command says what is wrong.
    if (needsProducts) api.products().then(({ products: found }) => setProducts(found), () => {});
  }, [api, needsProducts]);
  const optionsFor = (text: string) => (state ? suggest(text, state, products) : { options: [], first: -1, usage: null });
  const listed = closedFor === value ? 0 : optionsFor(value).options.length;

  function goTo(next: View): void {
    setView(next);
    setDetail(null);
    if (next.kind === 'feed' || next.kind === 'dashboard') setHome(next);
  }

  function show({ lines, copy, view: next, quit, ask: question }: Result, title = ''): void {
    if (lines?.length) print(localItem(lines.join('\n')));
    // The panels would cover most of a long answer above them.
    if (view.kind === 'dashboard' && !next && lines?.length) setDetail({ kind: 'text', title, text: lines.join('\n') });
    if (copy) write(`\n${copy}\n\n`);
    if (next) goTo(next.kind === 'dashboard' && view.kind === 'dashboard' ? { kind: 'feed' } : next);
    if (question) setAsk(question);
    if (quit) exit();
  }

  async function submit(text: string): Promise<void> {
    if (!text.trim() || isBusy.current) return;
    if (!state) return setProblem('Not connected to the room yet.');
    isBusy.current = true;
    setProblem(null);
    try {
      const result = await runInput(text, { api, state, now: Date.now(), openLink });
      setValue((now) => (now === text ? '' : now));
      if (text.startsWith('/') && (result.lines || result.copy)) print(localItem(`> ${text}`));
      show(result, text);
    } catch (error) {
      // The text stays, so it can be corrected.
      setProblem(error instanceof InputError || error instanceof Error ? error.message : String(error));
    } finally {
      isBusy.current = false;
    }
  }

  const approval = (state ? [...state.approvals, ...undecided(state)] : []).find(({ id }) => !answered.includes(id));
  function answer(choice: Answer): void {
    if (!approval) return;
    const { id } = approval;
    setAnswered((known) => [...known, id]);
    const decided = 'files' in approval ? api.decideHook(id, choice === 'no' ? 'discard' : 'keep')
      : api.decide(id, choice === 'no' ? 'deny' : 'approve', choice === 'always' ? { always: true } : {});
    decided.catch((error: Error) => {
      setAnswered((known) => known.filter((other) => other !== id));
      setProblem(error.message);
    });
  }

  useInput((_typed, key) => {
    if (key.escape && view.kind === 'panes') goTo(home);
  }, { isActive: view.kind === 'panes' && !ask && listed === 0 });

  const width = Math.max(20, columns);
  const working = state?.agents.filter(({ status }) => status === 'working') ?? [];
  const run = view.kind === 'run' ? state?.runs.find(({ id }) => id === view.runId) : undefined;
  // Drawing the whole window would make the terminal clear its history.
  const listRows = Math.min(8, Math.max(3, rows - (approval ? 24 : 14)));
  const taken = listed > 0 ? Math.min(listRows, listed) + 2 : 0;
  const bigRows = Math.max(6, rows - (approval ? 18 : 9) - taken);
  const paneRows = view.kind === 'panes' ? bigRows : Math.max(5, Math.min(10, Math.floor((rows - taken) / 3)));
  const alone = working.length === 1 && state ? turnLines(state.output, working[0]!.id).slice(-3) : [];

  return h(Box, { flexDirection: 'column', width },
    h(Static as typeof Static<FeedItem>, { items, children: (item: FeedItem) => h(FeedLine, { key: item.key, item, columns: width }) }),
    state && run ? h(RunView, { key: run.id, api, run, name: nameOf(state, run.agentId), columns: width, rows: bigRows, isActive: !ask && listed === 0, onBack: () => goTo(home) }) : null,
    state && view.kind === 'dashboard'
      ? h(Dashboard, {
        state, items, columns: width, rows: bigRows, now: Date.now(), isActive: !ask && value === '', detail, onDetail: setDetail,
        onRun: (runId) => goTo({ kind: 'run', runId }), onBack: () => goTo({ kind: 'feed' }),
      }) : null,
    state && !run && view.kind !== 'dashboard' && (working.length >= 2 || (view.kind === 'panes' && working.length === 1))
      ? h(Panes, { state, agents: working, columns: width, rows: paneRows, canSwitch: value === '' }) : null,
    view.kind === 'panes' && working.length === 0 ? h(Text, { dimColor: true }, 'No agent is working. Esc Back') : null,
    !run && view.kind === 'feed' && alone.length > 0
      ? h(Box, { flexDirection: 'column' }, ...alone.map((line, index) => h(Text, { key: index, dimColor: true, wrap: 'truncate' }, `${working[0]!.name}: ${line}`))) : null,
    state && approval && !ask
      ? h(Approval, { request: approval, name: nameOf(state, approval.agentId), more: waitingCount(state) - 1, hasText: value !== '', columns: width, rows, onAnswer: answer }) : null,
    ask ? h(Question, {
      question: ask.question, hasText: value !== '', columns: width,
      onAnswer(yes) {
        setAsk(null);
        if (yes) ask.yes().then((result) => show(result), (error: Error) => setProblem(error.message));
      },
    }) : null,
    h(Input, {
      value, problem, columns: width, onSubmit: (text) => void submit(text), suggest: optionsFor, closedFor, onClose: setClosedFor, listRows, leavesArrows: view.kind === 'dashboard',
      isActive: true,
      onChange(next) {
        // With an empty box, these keys answer the question above it.
        if (value === '' && (approval || ask) && /^[yna]$/i.test(next)) return;
        if (value === '' && approval && !ask && /^m$/i.test(next) && approvalParts(approval, width, rows).length > 1) return;
        setValue(next);
        if (next !== value) setClosedFor(null);
        setProblem(null);
      },
    }),
    state ? h(StatusLine, { state, columns: width }) : h(Text, { dimColor: true }, 'Connecting to the hub'),
  );
}

function FeedLine({ item, columns }: { item: FeedItem; columns: number }) {
  if (item.at === null) return h(Box, { width: columns, marginBottom: 1 }, h(Text, null, item.text));
  return h(Box, { width: columns },
    h(Box, { width: 6, flexShrink: 0 }, h(Text, { dimColor: true }, timeOf(item))),
    h(Box, { flexGrow: 1 }, h(Text, { dimColor: item.quiet }, h(Text, { bold: true }, item.who), `  ${item.text}`)));
}
