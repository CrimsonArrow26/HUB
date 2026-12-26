import type { Api, JoinSteps, Product, Sent } from '../client/api.ts';
import { agentTone, duration, isOpenTask, limitTone, nameOf, present, runStatus, runTone, shortId, statusWords, taskTone, taskWords, undecided } from '../client/describe.ts';
import { agentColour, parseRich, say, table, type Block, type Span } from '../client/rich.ts';
import { turnBlocks } from '../client/turns.ts';
import type { RoomState } from '../client/store.ts';
import { exactText, safeText } from '../shared/text.ts';
import { AUTO_MODEL, levels, noteFiles, roles, type Agent, type Level, type NoteFile, type Role } from '../shared/types.ts';

export type View = { kind: 'feed' } | { kind: 'run'; runId: string } | { kind: 'panes' } | { kind: 'dashboard' };
export type Result = {
  lines?: string[];
  /** An answer with a form, such as a table. */
  blocks?: Block[];
  /** Printed without breaking long lines, so they can be copied. */
  copy?: string;
  view?: View;
  quit?: boolean;
  /** The owner must answer y or n first. */
  ask?: { question: string; yes(): Promise<Result> };
};
/** What was typed can't be done as it is, so the interface keeps it to correct. */
export class InputError extends Error {}

type Context = { api: Api; state: RoomState; now: number; openLink(url: string, asWindow?: boolean): void };
type Command = { usage: string; about: string; run(words: string[], rest: string, context: Context): Promise<Result> | Result };

const LABEL_JOINED = 'Own permissions';

const commands: Record<string, Command> = {
  goal: {
    usage: '/goal <text>', about: 'Set the goal and start',
    async run(_words, rest, { api, state }) {
      if (!rest) return { lines: [state.room.goal ? `Goal: ${safeText(state.room.goal)}` : 'No goal yet. Set one with /goal <text>.'] };
      const { folder } = await api.start(state.room.id);
      await api.setGoal(state.room.id, rest);
      if (state.room.pausedReason !== null) await api.resumeRoom(state.room.id);
      await api.addTask(state.room.id, { title: titleOf(rest), detail: rest });
      const missing = roles.filter((role) => !state.agents.some((agent) => agent.status !== 'stopped' && agent.roles.includes(role)));
      return {
        lines: [
          `Started on the branch ${folder.branch}. Your branch ${folder.startBranch} changes only when you merge.`,
          ...(missing.length ? [`No agent is a ${missing.join(' or ')} yet. Add one with /add <agent>.`] : []),
        ],
      };
    },
  },
  task: {
    usage: '/task <text>', about: 'Add a task. A planner gets it first',
    async run(_words, rest, { api, state }) {
      if (!rest) throw new InputError('Say what to do: /task <text>.');
      await api.addTask(state.room.id, { title: titleOf(rest), detail: rest });
      return state.folder.isOpen ? {} : { lines: ['Added. Agents start when you set a goal with /goal <text>, or with /start.'] };
    },
  },
  start: {
    usage: '/start', about: 'Open the project folder to agents without a new goal',
    async run(_words, _rest, { api, state }) {
      const { folder } = await api.start(state.room.id);
      return { lines: [`Started on the branch ${folder.branch}.`] };
    },
  },
  agents: {
    usage: '/agents', about: 'List agents, their control and their status',
    async run(_words, _rest, { api, state }) {
      const agents = present(state);
      if (agents.length === 0) return { lines: ['No agents yet. Add one with /add <agent>, or connect a session you open with /connect <name>.'] };
      const { products } = await api.products();
      return {
        blocks: [table(['Agent', 'Status', 'Product', 'Roles', 'Model', 'Control'], agents.map((agent) => {
          const label = agent.mode === 'joined' ? LABEL_JOINED : (products.find(({ id }) => id === agent.platform)?.control.labelText ?? 'Not checked');
          const model = [agent.model ?? 'default model', agent.effort && `effort ${agent.effort}`, agent.level].filter(Boolean).join(', ');
          const reason = agent.statusReason ? `: ${safeText(agent.statusReason)}` : '';
          return [agentName(state, agent.id), { text: `${statusWords[agent.status]}${reason}`, tone: agentTone(agent.status) }, agent.platform, agent.roles.join(', '), model, label];
        }))],
      };
    },
  },
  tasks: {
    usage: '/tasks', about: 'List tasks',
    run(_words, _rest, { state }) {
      if (state.tasks.length === 0) return { lines: ['No tasks yet. Start with /goal <text>.'] };
      const why = state.tasks.flatMap((task) => {
        const reason = task.blockedReason ?? task.assignReason;
        return isOpenTask(task) && reason ? [[{ kind: 'text' as const, spans: [{ text: shortId(task.id), bold: true }, { text: `  ${safeText(reason)}` }] }]] : [];
      });
      return {
        blocks: [
          table(['Id', 'Task', 'Stage', 'Agent', 'Size'], state.tasks.map((task) => [
            shortId(task.id), safeText(task.title), { text: taskWords[task.status], tone: taskTone(task.status) },
            isOpenTask(task) ? agentName(state, task.holderId ?? task.assignedTo) : '', task.size ?? 'Not set',
          ])),
          ...(why.length > 0 ? [{ kind: 'list' as const, start: null, items: why }] : []),
        ],
      };
    },
  },
  runs: {
    usage: '/runs', about: 'List commands in the shared terminal',
    run(_words, _rest, { state }) {
      if (state.runs.length === 0) return { lines: ['No commands yet.'] };
      const isRunning = state.runs.some(({ status }) => status === 'running');
      return {
        blocks: [
          table(['Id', 'Command', 'Status', 'Agent'], state.runs.slice(0, 20).map((run) => [
            shortId(run.id), { text: oneLine(run.command), code: true }, { text: runStatus(run), tone: runTone(run) }, agentName(state, run.agentId),
          ])),
          say(`/run <id> shows the output.${isRunning ? ' /end <id> stops a running command.' : ''}`, { tone: 'quiet' }),
        ],
      };
    },
  },
  logs: {
    usage: '/logs [agent]', about: "Every step and command of an agent's latest turn",
    run([name], _rest, { state }) {
      const id = name ? agent(state, name).id : state.output.at(-1)?.agentId;
      const steps = id ? turnBlocks(state.output, id) : [];
      if (!id || steps.length === 0) return { lines: [name ? `${name} has done nothing lately.` : 'No agent has done anything lately.'] };
      const last = state.output.findLast(({ agentId }) => agentId === id)!.turnId;
      const since = state.output.find(({ turnId }) => turnId === last)!.at;
      const runs = state.runs.filter((run) => run.agentId === id && run.createdAt >= since).toReversed();
      return {
        blocks: [
          { kind: 'text', spans: [agentName(state, id)] }, ...steps,
          ...(runs.length ? [
            table(['Id', 'Command', 'Status'], runs.map((run) => [shortId(run.id), { text: oneLine(run.command), code: true }, { text: runStatus(run), tone: runTone(run) }])),
            say('/run <id> shows what a command printed.', { tone: 'quiet' }),
          ] : []),
        ],
      };
    },
  },
  run: {
    usage: '/run <id>', about: "Follow one command's output. Esc goes back",
    run: ([id], _rest, { state }) => ({ view: { kind: 'run', runId: find('command', state.runs, id, '/runs').id } }),
  },
  type: {
    usage: '/type <id> <text>', about: 'Type a line into a running command',
    async run([id], rest, { api, state }) {
      const run = find('command', state.runs, id, '/runs');
      await api.typeInto(run.id, `${rest.slice((id ?? '').length).trim()}\r`);
      return { view: { kind: 'run', runId: run.id } };
    },
  },
  end: {
    usage: '/end <id>', about: 'Stop a running command',
    async run([id], _rest, { api, state }) {
      if (!state.runs.some(({ status }) => status === 'running')) throw new InputError('No command is running.');
      const run = find('command', state.runs, id, '/runs');
      await api.stopRun(run.id);
      return { lines: [`Stopping ${oneLine(run.command)}.`] };
    },
  },
  deny: {
    usage: '/deny <reason>', about: 'Deny the oldest approval and tell the agent why',
    async run(_words, rest, { api, state }) {
      const [approval] = state.approvals;
      const [change] = undecided(state);
      if (approval) await api.decide(approval.id, 'deny', rest ? { reason: rest } : {});
      else if (change) await api.decideHook(change.id, 'discard', rest);
      else throw new InputError('Nothing is waiting for approval.');
      return {};
    },
  },
  pause: {
    usage: '/pause [agent]', about: 'Pause the room, or one agent',
    async run([name], _rest, { api, state }) {
      if (name) await api.pauseAgent(agent(state, name).id);
      else await api.pauseRoom(state.room.id);
      return {};
    },
  },
  resume: {
    usage: '/resume [agent]', about: 'Resume the room, or one agent',
    async run([name], _rest, { api, state }) {
      if (name) await api.resumeAgent(agent(state, name).id);
      else await api.resumeRoom(state.room.id);
      return {};
    },
  },
  stop: {
    usage: '/stop <agent>', about: 'Stop an agent. /resume brings it back',
    async run([name], _rest, { api, state }) {
      const { id, mode } = agent(state, name);
      await (mode === 'joined' ? api.disconnectAgent(id) : api.stopAgent(id));
      return {};
    },
  },
  remove: {
    usage: '/remove <agent>', about: 'Take an agent out of the room and free its name',
    run([name], _rest, { api, state }) {
      const found = agent(state, name);
      return {
        lines: ['Unfinished work is saved, and its messages stay. To keep the agent for later, use /stop instead.'],
        ask: {
          question: `Remove ${found.name} from this room?`,
          async yes() {
            await api.removeAgent(found.id);
            return { lines: [`Removed ${found.name}.`] };
          },
        },
      };
    },
  },
  terminals: { usage: '/terminals', about: 'Fill the window with one pane per working agent. Esc goes back', run: () => ({ view: { kind: 'panes' } }) },
  level: {
    usage: `/level <agent> <${levels.join('|')}>`, about: 'Say how strong an agent is',
    async run([name, level], _rest, { api, state }) {
      if (!levels.includes(level as Level)) throw new InputError(`Choose a level: ${levels.join(', ')}.`);
      await api.changeAgent(agent(state, name).id, { level: level as Level });
      return { lines: [`${name} is now ${level}.`] };
    },
  },
  model: {
    usage: '/model <agent> <model|auto|default> [effort]', about: 'Change the model. auto fits it to each task',
    async run([name, model, effort], _rest, { api, state }) {
      const { id, platform } = agent(state, name);
      if (!model) {
        const known = (await api.products()).products.find((product) => product.id === platform)?.models ?? [];
        return known.length ? { blocks: [table(['Model', 'Level'], known.map((entry) => [entry.id, entry.level]))] } : { lines: ['The hub knows no model names for this product. Type one as the product writes it.'] };
      }
      await api.changeAgent(id, { model: model === 'default' ? null : model, ...(effort && { effort: effort === 'default' ? null : effort }) });
      return { lines: [`${name} uses ${model === 'default' ? "the product's default model" : model === AUTO_MODEL ? 'a model that fits each task' : model} from its next turn.`] };
    },
  },
  assign: {
    usage: '/assign <task> <agent>', about: 'Choose the agent for the next stage yourself',
    async run([id, name], _rest, { api, state }) {
      const task = find('task', state.tasks, id, '/tasks');
      await api.assign(task.id, agent(state, name).id);
      return {};
    },
  },
  reopen: {
    usage: '/reopen <task>', about: 'Put a blocked task back to work',
    async run([id], _rest, { api, state }) {
      await api.reopen(find('task', state.tasks, id, '/tasks').id);
      return {};
    },
  },
  diff: {
    usage: '/diff <task>', about: 'Show what changed for a task',
    async run([id], _rest, { api, state }) {
      const { text, cut, commits } = await api.diff(find('task', state.tasks, id, '/tasks').id);
      if (commits.length === 0) return { lines: ['Nothing is saved for this task yet.'] };
      return { blocks: [{ kind: 'code', language: 'diff', text: safeText(text) }, ...(cut ? [say('The rest is left out, because it is too long.')] : [])] };
    },
  },
  usage: {
    usage: '/usage', about: 'Usage limits of every agent, with reset times',
    run(_words, _rest, { state, now }) {
      const agents = present(state);
      if (agents.length === 0) return { lines: ['No agents yet.'] };
      const rows = agents.flatMap(({ id }) => {
        const usage = state.usage.find(({ agentId }) => agentId === id);
        const limits = (usage?.limits ?? []).map(({ label, usedPercent, resetsAt, reportedAt }) => [
          safeText(label), { text: `${bar(usedPercent)} ${Math.round(usedPercent)}%`, tone: limitTone(usedPercent) },
          resetsAt === null ? 'Not reported' : resetsAt > now ? `in ${duration(resetsAt - now)}` : 'Due', `${duration(now - reportedAt)} ago`,
        ]);
        if (limits.length === 0) limits.push(['Limits', 'Not reported', '', '']);
        if (usage?.contextUsed != null) limits.push(['Session', `${usage.contextUsed.toLocaleString()} tokens${usage.contextSize ? ` of ${usage.contextSize.toLocaleString()}` : ''}`, '', '']);
        if (usage?.cost) limits.push(['Cost', safeText(usage.cost), '', '']);
        return limits.map((cells, index) => [index === 0 ? agentName(state, id) : '', ...cells]);
      });
      return { blocks: [table(['Agent', 'Limit', 'Used', 'Resets', 'Reported'], rows)] };
    },
  },
  notes: {
    usage: `/notes [${noteFiles.join('|')}|local|commit]`, about: 'Read the shared notes, or say whether they stay on this PC',
    async run([file = 'decisions'], _rest, { api, state }) {
      if (file === 'local' || file === 'commit') {
        const { stayHere } = await api.setNoteSettings(state.room.id, file === 'local');
        return { lines: [stayHere ? 'Notes of this project now stay on this PC. Git leaves them out.' : 'Notes of this project are committed with the work.'] };
      }
      if (!noteFiles.includes(file as NoteFile)) throw new InputError(`Choose one of: ${noteFiles.join(', ')}, local, commit.`);
      const { notes, problem } = await api.notes(state.room.id, file as NoteFile);
      const blocks = notes.flatMap((note, index): Block[] => [
        ...(index > 0 ? [{ kind: 'rule' as const }] : []),
        { kind: 'heading', level: 2, spans: [{ text: safeText(note.title) }] },
        say(`${note.byName}, ${new Date(note.createdAt).toLocaleString()}`, { tone: 'quiet' }), ...parseRich(note.text),
      ]);
      return { blocks: [...(blocks.length > 0 ? blocks : [say(`${file}.md is empty.`)]), ...(problem ? [say(problem, { tone: 'bad' })] : [])] };
    },
  },
  merge: {
    usage: '/merge', about: 'Show unfinished tasks, then ask before merging',
    async run(_words, _rest, { api, state }) {
      const done = state.tasks.filter((task) => task.status === 'done' && task.mergedAt === null);
      const unfinished = state.tasks.filter(isOpenTask);
      if (done.length === 0 && unfinished.length === 0) return { lines: ['There is nothing to merge.'] };
      const lines = [...done.map((task) => `  Done: ${safeText(task.title)}`), ...unfinished.map((task) => `  Unfinished, ${taskWords[task.status].toLowerCase()}: ${safeText(task.title)}`)];
      return {
        lines,
        ask: {
          question: `Merge ${done.length} finished ${done.length === 1 ? 'task' : 'tasks'}${unfinished.length ? ` and the saved work of ${unfinished.length} unfinished` : ''} into your branch?`,
          async yes() {
            const result = await api.merge(state.room.id, unfinished.length > 0);
            return { lines: [result.ok ? `Merged as ${result.commit?.slice(0, 10) ?? 'your branch'}.` : (result.reason ?? 'Nothing was merged.')] };
          },
        },
      };
    },
  },
  keep: {
    usage: '/keep', about: 'Keep changes you made in the project folder, as your own commit',
    async run(_words, _rest, { api, state }) {
      await api.keep(state.room.id);
      return { lines: ['Your changes are saved.'] };
    },
  },
  close: {
    usage: '/close', about: 'End the work and go back to your own branch',
    async run(_words, _rest, { api, state }) {
      const { branch, reason } = await api.closeRoom(state.room.id);
      return { lines: [reason ?? `The project folder is back on your branch. The agents' work stays on ${branch}.`] };
    },
  },
  add: {
    usage: `/add <agent> [name=<name>] [roles=<${roles.join(',')}>] [model=<model>] [level=<level>]`, about: 'Add an agent the hub starts, or bring back a stopped one',
    async run([id, ...settings], _rest, context) {
      const { products } = await context.api.products();
      const startable = products.filter((product) => product.isStarted);
      if (!id) {
        return { blocks: [table(['Agent', 'Control'], startable.map((product) => [product.id, product.isInstalled ? product.control.labelText : { text: 'Not installed', tone: 'quiet' }])), say('Add one with /add <agent>.', { tone: 'quiet' })] };
      }
      const product = startable.find((known) => known.id === id.toLowerCase());
      if (!product) throw new InputError(`The hub can't start "${id}". It knows: ${startable.map((known) => known.id).join(', ')}. For a session you open yourself, use /connect <name>.`);
      if (!product.isInstalled) throw new InputError(`${product.name} is not installed on this PC, or the hub can't find it.`);
      const stopped = present(context.state).find(({ platform, mode, status }) => platform === product.id && mode === 'hub' && status === 'stopped');
      if (stopped && settings.length === 0) {
        await context.api.resumeAgent(stopped.id);
        return { lines: [`${stopped.name} is back, with what it knew and its earlier settings. For another one, use /add ${product.id} name=<name>.`] };
      }
      const input = agentSettings(product, settings, context.state);
      const add = async (): Promise<Result> => {
        await context.api.addAgent(context.state.room.id, input);
        return { lines: [`Added ${input.name}: ${input.roles.join(', ')}. ${product.control.labelText}`] };
      };
      const { needsConfirmation } = product.control;
      if (!needsConfirmation && !product.notice) return add();
      const warning = [`${product.name}: ${product.control.labelText}`, `  ${product.control.meaning}`, `  ${product.control.reason}`, ...(product.control.check ? [] : [`  Check what the hub can control first with /check ${product.id}.`])];
      return {
        lines: [...(product.notice ? [product.notice] : []), ...(needsConfirmation ? warning : [])],
        ask: {
          question: `Add ${input.name}${needsConfirmation ? ' with its own permissions' : ''}?`,
          async yes() {
            if (needsConfirmation) await context.api.confirmProduct(product.id, product.control.seen);
            return add();
          },
        },
      };
    },
  },
  check: {
    usage: '/check <agent> [model]', about: 'Test what the hub can control in an agent. Uses a few of its turns',
    async run([id, model], _rest, { api }) {
      if (!id) throw new InputError('Name the agent to check, such as /check opencode.');
      const { products } = await api.products();
      const product = products.find((known) => known.id === id.toLowerCase());
      if (!product) throw new InputError(`The hub doesn't know "${id}". It knows: ${products.map((known) => known.id).join(', ')}.`);
      const { check, reason, labelText } = product.control;
      if (product.isBeingChecked) return { lines: [`${product.name} is being checked. Run /check ${product.id} again in a minute.`] };
      const last = check
        ? [`${product.name}: ${labelText}. ${reason}`, ...check.steps.map((step) => `  ${step.title}: ${step.status.replace('_', ' ')}. ${safeText(step.reason)}`)]
        : [product.checkProblem ?? `${product.name} has not been checked.`];
      return {
        lines: last,
        ask: {
          question: `Check ${product.name} now? It uses a few turns of your account.`,
          async yes() {
            await api.checkProduct(product.id, model);
            return { lines: [`Checking ${product.name}. This takes a few minutes. /check ${product.id} shows the result.`] };
          },
        },
      };
    },
  },
  connect: {
    usage: '/connect <name> [agent]', about: 'Connect a session you open yourself, in a terminal or an IDE',
    async run([name, platform = 'other'], _rest, { api, state }) {
      if (!name) throw new InputError('Name the session, such as /connect cursor.');
      const known = present(state).find((entry) => entry.name.toLowerCase() === name.toLowerCase());
      const steps = known
        ? await api.connectAgent(known.id)
        : (await api.addAgent(state.room.id, { name, platform: platform.toLowerCase(), roles: [...roles], mode: 'joined' })).join;
      return { copy: joinLines(name, steps!).join('\n') };
    },
  },
  dashboard: { usage: '/dashboard', about: 'Show tasks, agents, commands and activity as panels, or go back to the feed', run: () => ({ view: { kind: 'dashboard' } }) },
  app: {
    usage: '/app', about: 'Open this room in a window of its own',
    async run(_words, _rest, { api, state, openLink }) {
      const { path } = await api.signInLink();
      openLink(`${api.url}${path}&room=${state.room.id}`, true);
      return { lines: ['Opening Agent Hub in its own window.'] };
    },
  },
  web: {
    usage: '/web', about: 'Open this room in the browser',
    async run(_words, _rest, { api, state, openLink }) {
      const { path } = await api.signInLink();
      openLink(`${api.url}${path}&room=${state.room.id}`);
      return { lines: [`Opening ${api.url} in your browser.`] };
    },
  },
  help: {
    usage: '/help', about: 'Show this list',
    run: () => ({
      blocks: [table(['Command', 'What it does'], [
        ...Object.values(commands).map(({ usage, about }) => [{ text: usage, code: true }, about]),
        [{ text: '@name <text>', code: true }, 'That agent answers'],
        [{ text: '@all <text>', code: true }, 'Every agent answers'],
        [{ text: '<text>', code: true }, 'One agent answers, and the others can read it'],
      ])],
    }),
  },
  quit: { usage: '/quit', about: 'Close this window. Agents go on working', run: () => ({ quit: true }) },
};

/** Does what the owner typed. Throws InputError, or the hub's own error, if it can't. */
export async function runInput(typed: string, context: Context): Promise<Result> {
  const text = typed.trim();
  if (!text) return {};
  const { api, state } = context;
  if (text.startsWith('/')) {
    const [, name = '', rest = ''] = text.match(/^\/(\S*)\s*([\s\S]*)$/)!;
    const command = Object.hasOwn(commands, name.toLowerCase()) ? commands[name.toLowerCase()] : undefined;
    if (!command) throw new InputError(`There is no command "/${name}". /help lists them.`);
    return command.run(rest.split(/\s+/).filter(Boolean), rest, context);
  }
  // Typed out of habit. As a message it would do nothing.
  if (/^(exit|quit)$/i.test(text)) return { quit: true };
  if (/^hub( (stop|web|app|dashboard|status|setup|help))?( --\w+)?$/i.test(text)) throw new InputError(`"${text}" works in PowerShell, not in here. Close this with /quit first, then type it.`);
  const direct = text.match(/^@(\S+)\s*([\s\S]*)$/);
  if (!direct) {
    return { lines: afterSending(await api.send(state.room.id, 'all', text, 'one'), state) };
  }
  const [, name, message] = direct;
  const to = name!.toLowerCase() === 'all' ? null : agent(state, name!.replace(/[,:]$/, ''));
  if (!message) throw new InputError(`Write the message after @${name}.`);
  const sent = await api.send(state.room.id, to?.name ?? 'all', message, to ? 'one' : 'all');
  return { lines: afterSending(sent, state, to ?? undefined) };
}

/** Who answers, or what the owner has to do to get an answer. */
export function afterSending({ answering, started }: Sent, state: RoomState, to?: Agent): string[] {
  const lines = started ? [`Started on the branch ${started.branch}. Your branch ${started.startBranch} changes only when you merge.`] : [];
  const inHub = state.agents.filter(({ mode, status }) => mode === 'hub' && status !== 'stopped');
  if (to?.mode === 'joined') lines.push(`${to.name} is a session you opened, so it reads this when you prompt it.`);
  else if (to?.status === 'stopped') lines.push(`${to.name} is stopped, so it can't answer. Start it with /resume ${to.name}.`);
  else if (answering.length === 0) {
    lines.push(inHub.length === 0 ? 'Nobody can answer yet. Add an agent with /add <agent>, then send this again.' : `${to?.name ?? 'No agent'} can${to ? "'t" : ''} answer now. /agents and /usage show why.`);
  } else {
    lines.push(answering.length === 1 ? `${answering[0]} answers.` : `${answering.join(', ')} answer.`);
    if (state.room.pausedReason !== null) lines.push('The room is paused, so that waits until you type /resume.');
  }
  return lines;
}

/** In the order /help shows them. */
export const commandList = () => Object.entries(commands).map(([name, { usage, about }]) => ({ name, usage, about }));

export function joinLines(name: string, steps: JoinSteps): string[] {
  return [
    `Connect ${name} in one of these ways. ${LABEL_JOINED}: the hub controls only what goes through it.`,
    '',
    '1. In the app\'s MCP settings, add a local (stdio) server. Most apps accept this:',
    ...steps.settings.split('\n'),
    '',
    '2. Or run the command for your product in PowerShell:',
    ...steps.addCommands.map(({ product, command }) => `${product}: ${command}`),
    'Then tell the agent:', steps.instruction,
    '',
    '3. Or, for an agent that can only run commands, tell it:', steps.commandInstruction,
    '',
    `The file ${steps.sessionFile} holds this session's key. Don't share it. /stop ${name} disconnects the session.`,
  ];
}

function agent(state: RoomState, name: string | undefined): Agent {
  const agents = present(state);
  const names = agents.map((known) => known.name).join(', ') || 'none yet';
  if (!name) throw new InputError(`Name an agent. Agents here: ${names}.`);
  const found = agents.find((known) => known.name.toLowerCase() === name.replace(/^@/, '').toLowerCase());
  if (!found) throw new InputError(`There is no agent called "${name}". Agents here: ${names}.`);
  return found;
}

function find<T extends { id: string }>(what: string, list: T[], id: string | undefined, where: string): T {
  if (!id) throw new InputError(`Give the ${what}'s id. ${where} lists them.`);
  const matches = list.filter((entry) => entry.id.startsWith(id.toLowerCase()));
  if (matches.length !== 1) throw new InputError(matches.length ? `Several ids start with "${id}". Type more of it.` : `There is no ${what} "${id}". ${where} lists them.`);
  return matches[0]!;
}

function agentSettings(product: Product, settings: string[], state: RoomState) {
  const given: Record<string, string> = {};
  for (const setting of settings) {
    const [, key, value] = setting.match(/^(name|roles|model|level)=(.+)$/) ?? [];
    if (!key || !value) throw new InputError(`"${setting}" is not a setting. Use name=, roles=, model= or level=.`);
    given[key] = value;
  }
  const wanted = given.roles?.split(',') ?? [...roles];
  const wrong = wanted.find((role) => !roles.includes(role as Role));
  if (wrong !== undefined) throw new InputError(`"${wrong}" is not a role. Roles: ${roles.join(', ')}.`);
  // The hub picks a level that fits the model.
  const { level } = given;
  if (level && !levels.includes(level as Level)) throw new InputError(`Choose a level: ${levels.join(', ')}.`);
  let name = given.name ?? product.id;
  for (let count = 2; !given.name && present(state).some((known) => known.name.toLowerCase() === name); count++) name = `${product.id}-${count}`;
  return { name, platform: product.id, roles: wanted as Role[], mode: 'hub' as const, ...(level && { level: level as Level }), ...(given.model && { model: given.model }) };
}

function titleOf(text: string): string {
  const line = text.split('\n')[0]!.trim();
  return line.length > 80 ? `${line.slice(0, 77).trimEnd()}...` : line;
}

/** An agent's name in its colour. */
const agentName = (state: RoomState, id: string | null): Span => ({ text: id ? nameOf(state, id) : 'Nobody yet', bold: id !== null, agent: agentColour(state.agents, id) });

/** Ten steps, always next to the number. */
function bar(percent: number): string {
  const full = Math.round(Math.max(0, Math.min(100, percent)) / 10);
  return '█'.repeat(full) + '░'.repeat(10 - full);
}

const oneLine = (command: string) => exactText(command).replaceAll('\n', ' \\n ');
