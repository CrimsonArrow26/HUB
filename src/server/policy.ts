import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HubError } from '../shared/types.ts';
import { cleanEnv, findProgram, runProcess, type Env } from './adapters/process.ts';

export type Classified = {
  /** `ask` means the owner must approve this exact text first. */
  run: 'now' | 'ask';
  /**
   * A full program path and its arguments, to start without a shell. Only for commands on the safe
   * list; an always-allowed command runs as the owner allowed it. Pass a read-only one through
   * `disableProjectFilters`, and start it with `gitEnv`.
   */
  argv?: string[];
  /** True only for the listed git commands, which don't need the folder turn. */
  readOnly: boolean;
  /** One printable line for the owner and the agent. */
  reason: string;
};

/**
 * A project's own git settings can name programs for git to start, even in a command that only reads.
 * These options turn that off, whatever the settings say. Content filters need `disableProjectFilters`.
 */
export const gitGuards: readonly string[] = [
  // A pager would also wait for keys in a terminal.
  '--no-pager',
  // Reading may otherwise update the index, which needs a lock the agent with the turn may want.
  '--no-optional-locks',
  // Otherwise a missing object is downloaded through a program or address from the settings.
  '--no-lazy-fetch',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  // Hooks named in settings run even without a hooks folder.
  '-c', 'hook.post-index-change.enabled=false',
  '-c', 'status.submoduleSummary=false',
];

/** A submodule has settings of its own, so git must not look inside one. */
const DIFF_GUARDS = ['--no-ext-diff', '--no-textconv', '--submodule=short', '--ignore-submodules=dirty'];
/** A format or signature check from the settings would start the signature program. */
const LOG_GUARDS = ['--no-ext-diff', '--no-textconv', '--submodule=short', '--no-show-signature', '--pretty=medium'];

const SHOWN = ['--stat', '--shortstat', '--numstat', '--name-only', '--name-status'];
/**
 * Options are compared whole. Git also accepts shortened ones, so `--outp=x` writes a file, and it
 * treats some paths as a request to compare files anywhere on the disk. Neither is on a list, so both ask.
 */
const gitSubcommands = new Map([
  ['status', { guards: ['--ignore-submodules=dirty'], options: /^(?!)/ }],
  ['diff', { guards: DIFF_GUARDS, options: optionPattern(['--cached', '--staged', ...SHOWN]) }],
  ['log', { guards: LOG_GUARDS, options: optionPattern(['--oneline', '--graph', '--all', '-p', ...SHOWN], '-[0-9]{1,6}|--max-count=[0-9]{1,6}|-n [0-9]{1,6}') }],
]);
const NPM_COMMANDS = ['npm test', 'npm run test', 'npm run build', 'npm run lint', 'npm run typecheck'];

/** Matches any number of the options, each after one space. */
function optionPattern(fixed: string[], other = '(?!)'): RegExp {
  return new RegExp(`^(?: (?:${fixed.join('|')}|${other})(?= |$))*$`);
}

/**
 * Decides whether an agent's command may run without asking. Anything not known to be safe asks.
 * `allowed` holds the exact texts the owner always allows in this project.
 */
export function classify(command: string, allowed: string[], env: Env = process.env): Classified {
  if (!command.trim()) return ask('The command is empty.');
  const safe = npmCommand(command, env) ?? gitCommand(command, env);
  if (safe?.run === 'now') return safe;
  if (allowed.includes(command)) return { run: 'now', readOnly: false, reason: 'You always allow this exact command in this project.' };
  return safe ?? ask(whyAsk(command));
}

function ask(reason: string): Classified {
  return { run: 'ask', readOnly: false, reason };
}

function npmCommand(command: string, env: Env): Classified | null {
  if (!NPM_COMMANDS.includes(command)) return null;
  // npm is a batch file, which needs a shell, so its script is started directly.
  const npm = findProgram('npm', env);
  const node = findProgram('node.exe', env);
  const script = npm && join(dirname(npm), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (!node || !script || !existsSync(script)) return ask('npm was not found where it is normally installed.');
  const argv = [node, script, ...command.split(' ').slice(1)];
  return { run: 'now', argv, readOnly: false, reason: 'A project check on the safe list.' };
}

function gitCommand(command: string, env: Env): Classified | null {
  const [, name = '', options = ''] = command.match(/^git ([a-z]+)( .*)?$/) ?? [];
  const subcommand = gitSubcommands.get(name);
  if (!subcommand || (options && !subcommand.options.test(options))) return null;
  const git = findProgram('git', env);
  if (!git) return ask('Git was not found on PATH.');
  const argv = [git, ...gitGuards, name, ...subcommand.guards, ...options.split(' ').slice(1)];
  return { run: 'now', argv, readOnly: true, reason: 'A git command that only reads.' };
}

function whyAsk(command: string): string {
  if (/[\r\n\u2028\u2029]/.test(command)) return 'It contains a line break, which can start another command.';
  const special = command.match(/[;&|<>$%^!()`"']/)?.[0];
  if (special) return `It contains ${special === '"' ? 'a double quote' : `"${special}"`}, which can change what runs.`;
  // The text comes from an agent, so anything unusual is described rather than repeated.
  if (/[^\x20-\x7e]/.test(command)) return 'It contains an unusual character.';
  const [program, subcommand = '', ...rest] = command.split(' ');
  if (program !== 'git') return 'It is not on the list of commands that run without approval.';
  if (!gitSubcommands.has(subcommand)) return 'Only git status, git diff and git log run without approval.';
  if (subcommand === 'status') return 'Only git status without options runs without approval.';
  const { options } = gitSubcommands.get(subcommand)!;
  const unlisted = rest.find((option) => !options.test(` ${option}`) && option.length > 0 && option.length <= 60);
  const what = unlisted ? `"${unlisted}"` : 'One of its options';
  return `${what} is not on the list of read-only options for git ${subcommand}.`;
}

/** The environment for git: without variables that point it at another folder, setting or program. */
export function gitEnv(base: Env): Record<string, string> {
  const kept = Object.entries(base).filter(([name]) => !/^GIT_/i.test(name));
  return cleanEnv(Object.fromEntries(kept), { GIT_TERMINAL_PROMPT: '0' });
}

/** Scopes the project controls. The owner's own filters, such as Git LFS, keep working. */
const OWNER_SCOPES = ['system', 'global'];

/**
 * Git runs a project's content filters when it compares changed files, and has no single option
 * against it. This finds the filters set in the project and switches each off for the given git
 * command. Call it just before starting the command. Throws a HubError if one can't be switched off.
 */
export async function disableProjectFilters(argv: string[], cwd: string): Promise<string[]> {
  const [git = '', ...args] = argv;
  const lines: string[] = [];
  const result = await runProcess({
    file: git,
    args: [...gitGuards, 'config', '--list', '--name-only', '--show-scope', '-z'],
    cwd,
    env: gitEnv(process.env),
    timeoutMs: 10_000,
    onLine: (line) => lines.push(line),
  });
  if (result.code !== 0 || result.timedOut) throw new HubError('conflict', "Git could not read this project's settings.");

  // Scope and name alternate. A name can contain a line break, which split the output above.
  const fields = lines.join('\n').split('\0');
  const names = new Set<string>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, name] = fields[i + 1]!.match(/^filter\.(.*)\.[^.]*$/s) ?? [];
    if (name !== undefined && !OWNER_SCOPES.includes(fields[i]!)) names.add(name);
  }
  const off = [...names].flatMap((name) => {
    // `-c` ends the name at the first "=", so the filter would stay on.
    if (/[=\n]/.test(name)) {
      throw new HubError('conflict', "This project's git settings contain a filter with an unusual name, so git can't be run safely. Ask the user to check .git/config.");
    }
    const filter = `filter.${name}`;
    return ['-c', `${filter}.clean=`, '-c', `${filter}.smudge=`, '-c', `${filter}.process=`, '-c', `${filter}.required=false`];
  });
  return [git, ...off, ...args];
}
