import type { Product } from '../client/api.ts';
import { isOpenTask, present, runStatus, shortId, statusWords, taskWords } from '../client/describe.ts';
import type { RoomState } from '../client/store.ts';
import { exactText, safeText } from '../shared/text.ts';
import { commandList } from './commands.ts';

export type Option = {
  label: string;
  about: string;
  /** What the input holds after choosing it. */
  text: string;
  /** Enter runs it at once, because it needs nothing more and its name was being typed. */
  runs: boolean;
};
export type Suggestions = {
  options: Option[];
  /** What Enter takes before the arrows are used, or -1 for sending the text as it is. */
  first: number;
  /** How the typed command is used, once its name is complete. */
  usage: string | null;
};

const NONE: Suggestions = { options: [], first: -1, usage: null };

/** What can follow the typed text: commands, then what each command's usage text asks for. */
export function suggest(typed: string, state: RoomState, products: Product[] = []): Suggestions {
  if (typed.includes('\n')) return NONE;
  if (/^@\S*$/.test(typed)) {
    const names = [...agentsIn(state), { label: 'all', about: 'Every agent answers' }];
    return choose(names, typed.slice(1), (label) => `@${label} `, true);
  }
  if (/^\/\S*$/.test(typed)) return { ...NONE, options: findCommands(typed.slice(1).toLowerCase()), first: 0 };
  const [, name, rest] = typed.match(/^\/(\S+)\s+(.*)$/) ?? [];
  const command = commandList().find((known) => known.name === name?.toLowerCase());
  if (!command) return NONE;
  const usage = `${command.usage}  ${command.about}`;
  const words = rest!.split(/\s+/);
  const word = words.at(-1)!;
  const [, bracket, wanted = ''] = [...command.usage.matchAll(/([<[])([^>\]]+)[>\]]/g)][words.length - 1] ?? [];
  if (!bracket) return { ...NONE, usage };
  const start = typed.slice(0, typed.length - word.length);
  return { ...choose(valuesFor(command.name, wanted, state, products), word, (label) => `${start}${label} `, bracket === '<', wanted === 'id' || wanted === 'task'), usage };
}

function findCommands(word: string): Option[] {
  const all = commandList();
  const byName = [...all.filter(({ name }) => name === word), ...all.filter(({ name }) => name !== word && name.startsWith(word))];
  // With no such name, a word such as "limit" finds /usage.
  const found = byName.length > 0 ? byName : all.filter(({ name, about }) => name.includes(word) || about.toLowerCase().includes(word));
  return found.map(({ name, usage, about }) => {
    const isWhole = usage === `/${name}`;
    return { label: usage.length > MAX_USAGE ? `/${name}` : usage, about, text: `/${name}${isWhole ? '' : ' '}`, runs: isWhole && byName.length > 0 };
  });
}
/** Longer ones would leave no room for what the command does. */
const MAX_USAGE = 28;

type Value = { label: string; about: string };

function choose(values: Value[], word: string, textOf: (label: string) => string, isNeeded: boolean, hasIds = false): Suggestions {
  const wanted = word.toLowerCase();
  const byLabel = values.filter(({ label }) => label.toLowerCase().startsWith(wanted));
  // Nobody knows an id by heart, so a word of the command or task finds it too.
  const options = (byLabel.length > 0 || !hasIds ? byLabel : values.filter(({ about }) => about.toLowerCase().includes(wanted)))
    .map(({ label, about }) => ({ label, about, text: textOf(label), runs: false }));
  return { options, first: options.length > 0 && (isNeeded || word !== '') ? 0 : -1, usage: null };
}

function valuesFor(command: string, wanted: string, state: RoomState, products: Product[]): Value[] {
  if (command === 'add' || command === 'check') {
    if (wanted !== 'agent') return [];
    return products.filter((product) => command === 'check' || product.isStarted)
      .toSorted((a, b) => Number(b.isInstalled) - Number(a.isInstalled))
      .map(({ id, name, isInstalled, control }) => ({ label: id, about: `${name}. ${isInstalled ? control.labelText : 'Not installed'}` }));
  }
  if (wanted === 'agent') return agentsIn(state, ['resume', 'remove', 'connect'].includes(command));
  if (wanted === 'task') {
    return state.tasks.filter((task) => command === 'diff' || (command === 'reopen' ? task.status === 'blocked' : isOpenTask(task)))
      .map((task) => ({ label: shortId(task.id), about: `${safeText(task.title).replaceAll('\n', ' ')}. ${taskWords[task.status]}` }));
  }
  if (wanted === 'id') {
    return state.runs.filter((run) => command === 'run' || run.status === 'running')
      .map((run) => ({ label: shortId(run.id), about: `${exactText(run.command).replaceAll('\n', ' ')}. ${runStatus(run)}` }));
  }
  if (!wanted.includes('|')) return [];
  // "<model|default>": the first is any model, not a word to type.
  return wanted.split('|').filter((label) => label !== 'model').map((label) => ({ label, about: '' }));
}

const agentsIn = (state: RoomState, withStopped = false): Value[] =>
  present(state).filter(({ status }) => withStopped || status !== 'stopped').map(({ name, status, roles }) => ({ label: name, about: `${statusWords[status]}. ${roles.join(', ')}` }));
