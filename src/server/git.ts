import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import {
  copyFile, lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, stat, unlink, utimes, writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { HubError } from '../shared/types.ts';
import { findProgram, stopTree, type Env } from './adapters/process.ts';
import { gitEnv } from './policy.ts';

export type Repo = {
  /** Top folder of the checkout, with links and short names resolved. */
  root: string;
  /** The project folder inside `root`, with '/' and ending in one, or '' when they are the same. */
  prefix: string;
  /** Holds HEAD and the index. Differs from `commonDir` only in a linked worktree. */
  gitDir: string;
  /** Holds the branches, settings and hooks. */
  commonDir: string;
};

export type RunOptions = {
  stdin?: string;
  /** Added to the environment. */
  env?: Env;
  timeoutMs?: number;
  /** Stops git after this much output and sets `cut`. Without it, too much output is an error. */
  cutAfterBytes?: number;
};
export type GitOutput = { code: number; stdout: Buffer; stderr: string; cut: boolean };

export type Git = {
  /** Any exit code is returned. Throws a HubError if git can't start or takes too long. */
  run(args: string[], options?: RunOptions): Promise<GitOutput>;
  /** The output without its last line break. Any exit code but 0 throws a HubError. */
  text(args: string[], options?: RunOptions): Promise<string>;
  /** The full id of the commit a name stands for. */
  commit(name: string): Promise<string | undefined>;
  isAncestor(older: string, newer: string): Promise<boolean>;
  /** The value git uses, by lower-case key. */
  setting(key: string): string | undefined;
  /** Content filters that only the project's own settings define. They are switched off. */
  projectFilters: string[];
  /** The same for merge programs, which can't be switched off: don't merge while there are any. */
  projectMergeDrivers: string[];
};

const TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_STDERR = 8 * 1024;

/** Every event of the git commands used here, and those near them. */
const HOOK_EVENTS = [
  'reference-transaction', 'post-index-change', 'post-checkout', 'pre-commit', 'prepare-commit-msg', 'commit-msg',
  'post-commit', 'pre-merge-commit', 'post-merge', 'post-rewrite', 'pre-auto-gc', 'fsmonitor-watchman',
];

/**
 * Settings the hub needs whatever the owner's or the project's say. A setting that names a program
 * for git to start is switched off here, or in `readSettings` when its name isn't known in advance.
 */
const FIXED: [string, string][] = [
  ['core.hooksPath', '/dev/null'],
  // Git also runs hooks named in settings, which the line above doesn't stop.
  ...HOOK_EVENTS.map((event): [string, string] => [`hook.${event}.enabled`, 'false']),
  ['core.fsmonitor', 'false'],
  ['core.untrackedCache', 'false'],
  ['core.splitIndex', 'false'],
  // Would hide changed files.
  ['core.ignoreStat', 'false'],
  // Would refuse files because of their line endings.
  ['core.safecrlf', 'false'],
  ['core.longpaths', 'true'],
  ['core.protectNTFS', 'true'],
  ['core.quotePath', 'false'],
  // A commit the database knows about must survive a power cut.
  ['core.fsync', 'committed'],
  ['core.fsyncMethod', 'batch'],
  ['commit.gpgSign', 'false'],
  ['gc.auto', '0'],
  ['maintenance.auto', 'false'],
  ['submodule.recurse', 'false'],
  ['status.submoduleSummary', 'false'],
  ['i18n.commitEncoding', 'UTF-8'],
  ['i18n.logOutputEncoding', 'UTF-8'],
];
/** The owner's own scopes. Everything else can be written from inside the project. */
const OWNER_SCOPES = ['system', 'global'];
/** Settings that make Git LFS, usually one of the owner's own filters, start another program. */
const LFS_PROGRAM = /^lfs\.(customtransfer\.|extension\.|(.+\.)?standalonetransferagent$)/;

/** Finds the repository a project folder belongs to. Throws a HubError the owner can act on. */
export async function findRepo(projectPath: string, env: Env = process.env): Promise<Repo> {
  if (!isAbsolute(projectPath)) throw new HubError('invalid', `"${projectPath}" must be a full path, such as D:\\projects\\shop.`);
  if (!statSync(projectPath, { throwIfNoEntry: false })?.isDirectory()) {
    throw new HubError('invalid', `The project folder "${projectPath}" does not exist.`);
  }
  const folder = await realpath(projectPath);
  const args = ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir', '--show-prefix'];
  const { code, stdout, stderr } = await start(['--no-pager', ...args], folder, environmentFor(env, FIXED), {});
  if (code !== 0) {
    if (/not a git repository/i.test(stderr)) {
      throw new HubError('conflict', `"${projectPath}" is not a git repository. Run "git init" there and commit your files, then try again.`);
    }
    if (/dubious ownership/i.test(stderr)) {
      throw new HubError('conflict', `Git doesn't trust "${projectPath}", because another Windows user owns it. Run "git status" there to see how to allow it.`);
    }
    throw new HubError('conflict', `Git can't use "${projectPath}". ${firstLine(stderr)}`);
  }
  const [root = '', gitDir = '', commonDir = '', prefix = ''] = stdout.toString('utf8').split('\n');
  return { root: await realpath(root), prefix, gitDir: await realpath(gitDir), commonDir: await realpath(commonDir) };
}

/**
 * Prepares git for one operation in a repository. Create a new one for each operation, because it
 * reads the project's settings once, to switch off every program they name.
 */
export async function openGit(repo: Repo, env: Env = process.env, extra: Env = {}): Promise<Git> {
  // Naming both folders stops the project's files and settings from pointing git anywhere else.
  const place = { GIT_DIR: repo.gitDir, GIT_WORK_TREE: repo.root, ...extra };
  if (!statSync(repo.gitDir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new HubError('conflict', `The project's git data is missing: "${repo.gitDir}".`);
  }
  const listed = await start(['--no-pager', 'config', '--list', '--show-scope', '-z'], repo.root, { ...environmentFor(env, FIXED), ...place }, {});
  if (listed.code !== 0) throw new HubError('conflict', `Git could not read this project's settings. ${firstLine(listed.stderr)}`);
  const settings = readSettings(listed.stdout.toString('utf8'));
  const environment = { ...environmentFor(env, [...FIXED, ...settings.off]), ...place };

  const run: Git['run'] = (args, options = {}) =>
    start(['--no-pager', ...args], repo.root, { ...environment, ...options.env }, options);
  const text: Git['text'] = async (args, options) => {
    const { code, stdout, stderr } = await run(args, options);
    if (code !== 0) throw new HubError('conflict', `Git could not finish "${args[0]}". ${firstLine(stderr)}`);
    return stdout.toString('utf8').replace(/\n$/, '');
  };
  return {
    run,
    text,
    async commit(name) {
      const { code, stdout } = await run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{commit}`]);
      return code === 0 ? stdout.toString('utf8').trim() : undefined;
    },
    async isAncestor(older, newer) {
      const { code, stderr } = await run(['merge-base', '--is-ancestor', older, newer]);
      if (code > 1) throw new HubError('conflict', `Git could not compare two commits. ${firstLine(stderr)}`);
      return code === 0;
    },
    setting: (key) => settings.values.get(key),
    projectFilters: settings.filters,
    projectMergeDrivers: settings.mergeDrivers,
  };
}

/** Git for files of the hub's own, away from any project's settings. */
export function gitOutside(folder: string, env: Env): Git['run'] {
  return (args, options = {}) => start(['--no-pager', ...args], folder, { ...environmentFor(env, FIXED), ...options.env }, options);
}

/** Reads `git config --list --show-scope -z`: the scope, then the key and value with a line break between them. */
function readSettings(output: string) {
  const values = new Map<string, string>();
  const owner = new Map<string, string>();
  const project = new Map<string, string>();
  const fields = output.split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [key = '', ...value] = fields[i + 1]!.split('\n');
    if (fields[i] === 'command') continue;
    values.set(key, value.join('\n'));
    (OWNER_SCOPES.includes(fields[i]!) ? owner : project).set(key, value.join('\n'));
  }

  const off: [string, string][] = [];
  const filters = new Set<string>();
  const mergeDrivers = new Set<string>();
  // Switching off each event is enough today. This also covers events a later git adds.
  for (const key of values.keys()) {
    const [, hook] = key.match(/^hook\.(.*)\.[^.]*$/s) ?? [];
    if (hook !== undefined) off.push([`hook.${hook}.enabled`, 'false']);
  }
  for (const [key, value] of project) {
    if (LFS_PROGRAM.test(key)) filters.add('lfs');
    // "git lfs install --local" repeats the owner's own setting, which is fine.
    if (owner.get(key) === value) continue;
    const [, filter] = key.match(/^filter\.(.*)\.(?:clean|smudge|process)$/s) ?? [];
    if (filter !== undefined) filters.add(filter);
    const [, driver] = key.match(/^merge\.(.*)\.driver$/s) ?? [];
    if (driver !== undefined) mergeDrivers.add(driver);
    // Reached only through Git LFS. An empty helper clears the list before it.
    if (/^credential\.(.*\.)?helper$/s.test(key) || key === 'core.askpass') off.push([key, '']);
    if (key === 'core.sshcommand') off.push([key, owner.get(key) ?? 'ssh']);
  }
  for (const name of filters) {
    for (const part of ['clean', 'smudge', 'process']) off.push([`filter.${name}.${part}`, '']);
    off.push([`filter.${name}.required`, 'false']);
  }
  return { values, off, filters: [...filters], mergeDrivers: [...mergeDrivers] };
}

/** Which settings files the owner uses. Every other GIT_ variable could redirect git or start a program. */
const KEPT = /^GIT_CONFIG_(GLOBAL|SYSTEM|NOSYSTEM)$/i;

function environmentFor(base: Env, settings: [string, string][]): Env {
  const env: Env = {
    ...gitEnv(base),
    ...Object.fromEntries(Object.entries(base).filter(([name]) => KEPT.test(name))),
    GIT_EDITOR: ':',
    // A partial clone would otherwise download missing files through a program or address from its settings.
    GIT_NO_LAZY_FETCH: '1',
    // Replacement objects would let one commit stand in for another.
    GIT_NO_REPLACE_OBJECTS: '1',
    // Otherwise Windows looks for programs in the project folder first.
    NoDefaultCurrentDirectoryInExePath: '1',
    // Some messages are read here, so they must be in English.
    LC_ALL: 'C',
    // Unlike `-c`, these accept any character in a name.
    GIT_CONFIG_COUNT: String(settings.length),
  };
  settings.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

/** Runs git without a shell or window. Settles only after it has gone. */
async function start(args: string[], cwd: string, env: Env, options: RunOptions): Promise<GitOutput> {
  const { stdin = '', timeoutMs = TIMEOUT_MS, cutAfterBytes } = options;
  const file = findProgram('git', env);
  if (!file) throw new HubError('conflict', 'Git was not found on PATH. Install Git for Windows, then restart the hub.');
  const child = spawn(file, args, { cwd, env, windowsHide: true });
  const chunks: Buffer[] = [];
  const limit = cutAfterBytes ?? MAX_OUTPUT_BYTES;
  let size = 0;
  let stderr = '';
  let stopped: 'timeout' | 'size' | undefined;
  let stopping: Promise<void> | undefined;

  function stop(reason: NonNullable<typeof stopped>): void {
    // Once git has exited, Windows may give its PID to another program.
    if (stopped || child.pid === undefined || child.exitCode !== null) return;
    stopped = reason;
    stopping = stopTree(child.pid).catch(() => void child.kill());
  }
  child.stdout.on('data', (chunk: Buffer) => {
    if (size < limit) chunks.push(chunk.subarray(0, limit - size));
    size += chunk.length;
    if (size > limit) stop('size');
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(0, MAX_STDERR);
  });
  // Git may exit without reading all its input. Its exit code says whether that matters.
  child.stdin.on('error', () => {});
  child.stdin.end(stdin);

  const timer = setTimeout(() => stop('timeout'), timeoutMs);
  let code: number | null;
  try {
    code = await new Promise<number | null>((done, fail) => child.once('close', done).once('error', fail));
  } catch (error) {
    const reason = error instanceof Error && 'code' in error ? String(error.code) : 'unknown error';
    throw new HubError('conflict', `Git could not be started: ${reason}.`);
  } finally {
    clearTimeout(timer);
  }
  await stopping;
  if (stopped === 'timeout') {
    throw new HubError('conflict', `Git "${args[1]}" took over ${Math.round(timeoutMs / 1000)} seconds and was stopped.`);
  }
  const cut = size > limit;
  if (cut && cutAfterBytes === undefined) throw new HubError('conflict', `Git "${args[1]}" returned too much output.`);
  return { code: cut ? 0 : (code ?? -1), stdout: Buffer.concat(chunks), stderr, cut };
}

function firstLine(stderr: string): string {
  const lines = stderr.split('\n').map((line) => line.trim()).filter(Boolean);
  const line = lines.find((text) => /^(fatal|error):/.test(text)) ?? lines[0] ?? 'It gave no reason.';
  return line.replace(/^(fatal|error): /, '').slice(0, 500);
}

/** What a merge, rebase or similar that isn't finished leaves behind, and what to call it. */
const UNFINISHED: [string, string][] = [
  ['MERGE_HEAD', 'merge'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'], ['BISECT_LOG', 'bisect'],
];

export function unfinishedOperation(repo: Repo): string | undefined {
  return UNFINISHED.find(([file]) => existsSync(join(repo.gitDir, file)))?.[1];
}

export type StatusEntry = {
  /** One ending in '/' is another git repository. */
  path: string;
  /** Missing from the checkout. */
  gone: boolean;
  /** The checkout differs from the index, or the file is only in the checkout. */
  changed: boolean;
  /** The index differs from the commit HEAD names. */
  staged: boolean;
};

/** Compares the checkout with an index and HEAD. Never looks inside submodules, which have settings of their own. */
export async function readStatus(git: Git, options?: RunOptions): Promise<StatusEntry[]> {
  const args = ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=dirty'];
  const output = await git.text(args, options);
  return output.split('\0').filter(Boolean).map((entry) => {
    const [index, checkout] = entry;
    return { path: entry.slice(3), gone: checkout === 'D', changed: checkout !== ' ', staged: index !== '?' && index !== ' ' };
  });
}

const TRIES = 20;

/** Makes `from` the checkout's index in one step. False if another program keeps the index locked. */
export async function replaceIndex(repo: Repo, from: string): Promise<boolean> {
  const index = join(repo.gitDir, 'index');
  const lock = `${index}.lock`;
  const { atimeMs, mtimeMs } = await stat(from);
  for (let i = 0; i < TRIES; i++) {
    if (i > 0) await sleep(50);
    try {
      // Creating this file is how git programs take turns with the index.
      await (await open(lock, 'wx')).close();
    } catch (error) {
      if (isCode(error, 'EEXIST', 'EPERM', 'EACCES', 'EBUSY')) continue;
      throw error;
    }
    try {
      await copyFile(from, lock);
      // Git rechecks files changed after the index was written, so the copy mustn't look newer.
      await utimes(lock, Math.floor(atimeMs) / 1000, Math.floor(mtimeMs) / 1000);
      await rename(lock, index);
      return true;
    } catch (error) {
      await rm(lock, { force: true });
      if (!isCode(error, 'EPERM', 'EACCES', 'EBUSY')) throw error;
    }
  }
  return false;
}

/** Replaces a file in one step, so a reader sees the old text or the new, never part of one. */
export async function replaceFile(path: string, contents: string | Buffer): Promise<void> {
  const draft = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(draft, contents);
    for (let i = 1; ; i++) {
      try {
        return await rename(draft, path);
      } catch (error) {
        // Windows refuses while some programs have the file open.
        if (i >= TRIES || !isCode(error, 'EPERM', 'EACCES', 'EBUSY')) throw error;
        await sleep(25);
      }
    }
  } finally {
    await rm(draft, { force: true });
  }
}

/** Contents in base64, by path inside the git folder. `link:<folder>` holds where a linked folder leads. */
export type GitSettings = Record<string, string>;

const MAX_SETTING_BYTES = 1024 * 1024;
const MAX_HOOKS = 200;
const SETTING_FILES = ['config', 'info/exclude', 'info/attributes', 'info/grafts', 'objects/info/alternates'];

function settingPath(repo: Repo, name: string): string {
  return join(name === 'config.worktree' ? repo.gitDir : repo.commonDir, name);
}

/** Everything in the git folder that can start a program or change what the hub sees. */
export async function readGitSettings(repo: Repo): Promise<GitSettings> {
  const found: GitSettings = {};
  for (const folder of ['info', 'hooks']) {
    const path = join(repo.commonDir, folder);
    if ((await lstat(path).catch(() => null))?.isSymbolicLink()) found[`link:${folder}`] = await readlink(path);
  }
  const hooks = await readdir(join(repo.commonDir, 'hooks'), { recursive: true, withFileTypes: true }).catch(() => []);
  const names = hooks
    .filter((entry) => !entry.isDirectory() && !entry.name.endsWith('.sample'))
    .map((entry) => join(entry.parentPath, entry.name).slice(repo.commonDir.length + 1).replaceAll('\\', '/'))
    .slice(0, MAX_HOOKS);
  for (const name of ['config.worktree', ...SETTING_FILES, ...names]) {
    const path = settingPath(repo, name);
    const info = await stat(path).catch(() => null);
    if (info?.isFile() && info.size <= MAX_SETTING_BYTES) found[name] = (await readFile(path)).toString('base64');
  }
  return found;
}

/** Puts back those of `names` that changed since `before`, keeping the changed files in `keepIn`. */
export async function restoreGitSettings(repo: Repo, before: GitSettings, names: string[], keepIn: string): Promise<void> {
  const now = await readGitSettings(repo);
  const changed = names.filter((name) => before[name] !== now[name]);
  const files = changed.filter((name) => !name.startsWith('link:'));
  const links = changed.filter((name) => name.startsWith('link:'));
  for (const name of files) {
    if (now[name] === undefined) continue;
    await mkdir(dirname(join(keepIn, name)), { recursive: true });
    await writeFile(join(keepIn, name), Buffer.from(now[name], 'base64'));
  }
  // First, so that nothing below is written or deleted where a new link leads.
  for (const name of links) if (now[name] !== undefined) await unlink(join(repo.commonDir, name.slice('link:'.length)));
  for (const name of files) {
    const path = settingPath(repo, name);
    const contents = before[name];
    if (contents === undefined) {
      await rm(path, { force: true });
      continue;
    }
    await mkdir(dirname(path), { recursive: true });
    await replaceFile(path, Buffer.from(contents, 'base64'));
  }
}

/** Applies to every part of the path. */
const ENV_PART = /^\.env/i;
const SECRET_NAMES = [
  /^(id_(rsa|dsa|ecdsa|ed25519)(_sk)?|.*\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|tfstate|tfvars))$/i,
  /^(\.netrc|_netrc|\.git-credentials|\.pgpass|\.pypirc|\.htpasswd|\.npmrc|ui-token)$/i,
  /^(credentials?|secrets?|client_secret.*|service[-_]?account.*)(\.(json|ya?ml|toml|ini|txt))?$/i,
];
const HUB_CONFIG = /(^|\/)\.agents\/(mcp_config\.json$|agents\/hubworker\/)/i;
/** Windows gives these names to devices or drops their last character, and git refuses them. */
const UNUSABLE_PART = /^((con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)( *[.:].*)?|.*[. ]|.*[<>:"|?*\\\x00-\x1f].*|\.git|git~\d)$/i;

/** Why the hub never commits a file with this path, or undefined if it may. */
export function whyNeverCommitted(path: string): string | undefined {
  const parts = path.split('/').filter(Boolean);
  if (parts.some((part) => UNUSABLE_PART.test(part))) return 'git or Windows reserves its name';
  if (parts.some((part) => ENV_PART.test(part))) return 'environment files can hold secrets';
  if (HUB_CONFIG.test(path)) return "it holds an agent's hub settings";
  if (SECRET_NAMES.some((pattern) => pattern.test(parts.at(-1) ?? ''))) return 'files with this name usually hold secrets';
  return undefined;
}

export function isCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && codes.includes(String(error.code));
}
