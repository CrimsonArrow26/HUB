import { useEffect, useRef, useState } from 'react';
import type { EventEmitter } from 'node:events';
import { Box, Static, Text, useApp, useInput, useStdin, useStdout, useWindowSize } from 'ink';
import type { Api, Product } from '../../client/api.ts';
import { currentStep, nameOf, stopwatch, undecided, waitingCount } from '../../client/describe.ts';
import type { RoomClient, RoomState } from '../../client/store.ts';
import { InputError, runInput, type Result, type View } from '../commands.ts';
import { suggest } from '../suggest.ts';
import { Approval, approvalParts, Question, type Answer } from './Approval.ts';
import { Dashboard, type Detail } from './Dashboard.ts';
import { createFeed, localItem, localText, timeOf, typedItem, type FeedItem } from './feed.ts';
import { agentColour, say } from '../../client/rich.ts';
import { h } from './h.ts';
import { FOCUS_IN, Input } from './Input.ts';
import { Panes } from './Panes.ts';
import { layOut, Lines, type Line } from './Rich.ts';
import { RunView } from './RunView.ts';
import { StatusLine } from './StatusLine.ts';

type Props = { api: Api; client: RoomClient; welcome: string[]; openLink(url: string, asWindow?: boolean): void; asDashboard?: boolean };

export function App({ api, client, welcome, openLink, asDashboard = false }: Props) {
  const { exit } = useApp();
  const { write, stdout } = useStdout();
  const { internal_eventEmitter: keys } = useStdin() as unknown as { internal_eventEmitter: EventEmitter };
  const { columns, rows } = useWindowSize();
  const [state, setState] = useState<RoomState | null>(client.state());
  const [items, setItems] = useState<FeedItem[]>(() => welcome.map((text) => localText(text)));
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
  const [isQuitting, setQuitting] = useState(false);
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

  const [, tick] = useState(0);
  const isDashboard = view.kind === 'dashboard';
  const workingCount = state ? Object.keys(state.workingSince).length : 0;
  // Everything else arrives by itself. Limits change when an agent has worked, here or outside the hub.
  useEffect(() => {
    // Without an answer, the known figures stay.
    const refresh = () => void api.refreshUsage().catch(() => {});
    if (isDashboard || workingCount === 0) refresh();
    const onKey = (sent: string) => {
      if (sent !== FOCUS_IN) return;
      refresh();
      tick((count) => count + 1);
    };
    keys.on('input', onKey);
    return () => void keys.off('input', onKey);
  }, [api, keys, isDashboard, workingCount]);
  // Asks the terminal to say when its window is chosen.
  useEffect(() => {
    stdout.write('\x1b[?1004h');
    return () => void stdout.write('\x1b[?1004l');
  }, [stdout]);
  useEffect(() => {
    if (!isDashboard && workingCount === 0) return;
    const timer = setInterval(() => tick((count) => count + 1), workingCount > 0 ? 1000 : 30_000);
    return () => clearInterval(timer);
  }, [isDashboard, workingCount > 0]);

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

  function show({ lines, blocks = lines?.length ? [say(lines.join('\n'))] : [], copy, view: next, quit, ask: question }: Result, title = ''): void {
    if (blocks.length > 0) print(localItem(blocks));
    // The panels would cover most of a long answer above them.
    if (view.kind === 'dashboard' && !next && blocks.length > 0) setDetail({ kind: 'text', title, blocks });
    if (copy) write(`\n${copy}\n\n`);
    if (next) goTo(next.kind === 'dashboard' && view.kind === 'dashboard' ? { kind: 'feed' } : next);
    if (question) setAsk(question);
    if (quit) setQuitting(true);
  }

  async function submit(text: string): Promise<void> {
    if (!text.trim() || isBusy.current) return;
    if (!state) return setProblem('Not connected to the room yet.');
    isBusy.current = true;
    setProblem(null);
    try {
      const result = await runInput(text, { api, state, now: Date.now(), openLink });
      setValue((now) => (now === text ? '' : now));
      if (text.startsWith('/') && (result.lines || result.blocks || result.copy)) print(typedItem(text));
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

  // Only after the box and the lists are gone from the screen, or they would stay above the next prompt.
  useEffect(() => {
    if (isQuitting) exit();
  }, [isQuitting, exit]);
  useInput((typed, key) => {
    if (key.ctrl && typed === 'c') setQuitting(true);
  });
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

  const history = h(Static as typeof Static<FeedItem>, { items, children: (item: FeedItem) => h(FeedLine, { key: item.key, item, columns: width }) });
  if (isQuitting) return h(Box, { flexDirection: 'column', width }, history);
  return h(Box, { flexDirection: 'column', width },
    history,
    state && run ? h(RunView, { key: run.id, api, run, name: nameOf(state, run.agentId), columns: width, rows: bigRows, isActive: !ask && listed === 0, onBack: () => goTo(home) }) : null,
    state && view.kind === 'dashboard'
      ? h(Dashboard, {
        state, items, columns: width, rows: bigRows, now: Date.now(), isActive: !ask && value === '', detail, onDetail: setDetail,
        onRun: (runId) => goTo({ kind: 'run', runId }), onBack: () => goTo({ kind: 'feed' }),
      }) : null,
    state && !run && view.kind === 'panes' && working.length > 0
      ? h(Panes, { state, agents: working, columns: width, rows: bigRows, canSwitch: value === '' }) : null,
    view.kind === 'panes' && working.length === 0 ? h(Text, { dimColor: true }, 'No agent is working. Esc Back') : null,
    // One row each. /logs and /terminals show the rest.
    state && !run && view.kind === 'feed'
      ? working.map(({ id, name }) => h(Text, { key: id, wrap: 'truncate' }, h(Lines, { lines: [[
        { text: '● ', tone: 'accent' }, { text: name, bold: true, agent: agentColour(state.agents, id) },
        { text: `  ${stopwatch(Date.now() - (state.workingSince[id] ?? Date.now()))}  ${currentStep(state, id) ?? 'Starting'}`, tone: 'quiet' },
      ]] }))) : null,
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

/** The time and the mark before each entry. */
const MARGIN = 8;
/** What the owner wrote: white on dark graphite, whatever the terminal's own colours are. */
const YOURS = { back: '#33363c', text: '#ffffff' };

function FeedLine({ item, columns }: { item: FeedItem; columns: number }) {
  const { blocks = [say(item.text)], who, agent, tone } = item;
  if (item.isYours) {
    const inside = columns - (item.at === null ? 2 : MARGIN);
    const start: Line = item.at === null ? [{ text: '> ', bold: true }] : [{ text: timeOf(item) }];
    return h(Box, { width: columns, marginBottom: 1, backgroundColor: YOURS.back },
      h(Box, { width: columns - inside, flexShrink: 0 }, h(Text, { color: YOURS.text }, h(Lines, { lines: [start] }))),
      h(Text, { color: YOURS.text }, h(Lines, { lines: item.at === null ? layOut(blocks, inside) : [[{ text: who, bold: true }], ...layOut(blocks, inside)] })));
  }
  if (item.at === null) return h(Box, { width: columns, marginBottom: 1 }, h(Lines, { lines: layOut(blocks, columns) }));
  const width = columns - MARGIN;
  const name = { text: who, bold: true, agent };
  const [first] = blocks;
  const isShort = blocks.length === 1 && first!.kind === 'text';
  const lines: Line[] = isShort ? layOut([{ kind: 'text', spans: [name, { text: '  ' }, ...first!.spans] }], width) : [[name], ...layOut(blocks, width)];
  return h(Box, { width: columns, marginBottom: isShort ? 0 : 1 },
    h(Box, { width: MARGIN, flexShrink: 0 }, h(Lines, { lines: [[{ text: `${timeOf(item)} `, tone: 'quiet' }, { text: tone ? '●' : ' ', tone }]] })),
    h(Lines, { lines, isQuiet: item.quiet }));
}
