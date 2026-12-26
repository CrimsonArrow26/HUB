import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { holdInJob, type Job } from './job.ts';

export type Env = Record<string, string | undefined>;

export type ProcessOptions = {
  /** A full path, or a bare name to look up through PATH in `env`. */
  file: string;
  args: string[];
  cwd: string;
  /** The whole environment; nothing is inherited. Build it with `cleanEnv`. */
  env: Env;
  /** Written as UTF-8, then closed. Without it, the program's input is empty. */
  stdin?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Gets each line of stdout without its line ending. If it throws, the program is stopped and the run rejects. */
  onLine(line: string): void;
  /** Texts such as the hub token, replaced by `[redacted]` in lines, `stderrTail` and errors. */
  secrets?: string[];
};

export type ProcessResult = {
  /** Null if the program never started. After a timeout or abort it means nothing. */
  code: number | null;
  /** The last 8 KB of stderr. */
  stderrTail: string;
  timedOut: boolean;
  aborted: boolean;
};

/** Longer lines are cut here, in characters. File contents in agent output can reach a few megabytes. */
export const MAX_LINE_LENGTH = 10 * 1024 * 1024;
const MAX_STDERR_BYTES = 8 * 1024;
/** How long a child of a finished program may keep the output open. The program's own output arrives at once. */
const PIPE_GRACE_MS = 500;
/** How long programs may go on after the one that started them has finished, such as an update being installed. */
const LEFTOVER_GRACE_MS = 2000;
/** Longer timers fire immediately. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const TASKKILL_TIMEOUT_MS = 10_000;

/** Runs a program without a shell or window. Settles only after it and everything it started have gone. */
export async function runProcess(options: ProcessOptions): Promise<ProcessResult> {
  const { cwd, env, stdin = '', timeoutMs, signal } = options;
  const secrets = (options.secrets ?? []).filter(Boolean).sort((a, b) => b.length - a.length);
  if (signal?.aborted) return { code: null, stderrTail: '', timedOut: false, aborted: true };

  let child: ChildProcessWithoutNullStreams;
  let job: Job | null;
  try {
    ({ child, job } = await start(options.file, options.args, cwd, env));
  } catch (error) {
    // A new error, because the old one's stack would repeat the unredacted message.
    throw new Error(redact(error instanceof Error ? error.message : String(error), secrets));
  }

  const { promise, resolve: settle, reject } = Promise.withResolvers<ProcessResult>();
  let stopReason: 'timeout' | 'abort' | 'failure' | undefined;
  let failure: unknown;
  let stopping: Promise<void> | undefined;
  let code: number | null = null;
  let finished = false;

  function stop(reason: NonNullable<typeof stopReason>): void {
    // Once the program has exited, Windows may give its PID to another one.
    if (stopReason || hasExited(child)) return;
    stopReason = reason;
    stopping = stopTree(child.pid!).catch(() => void child.kill());
  }

  const lines = createLineSplitter(secrets, (line) => {
    if (failure) return;
    try {
      options.onLine(line);
    } catch (error) {
      failure = error ?? new Error('onLine failed.');
      stop('failure');
    }
  });
  const stderr = createTail(secrets);
  child.stdout.setEncoding('utf8').on('data', lines.push);
  child.stderr.setEncoding('utf8').on('data', stderr.push);
  // The program may exit or close its input early. Its exit code and output say whether that matters.
  for (const stream of child.stdio) stream?.on('error', () => {});
  child.on('error', () => {});
  child.stdin.end(stdin);

  const onAbort = () => stop('abort');
  const timer = setTimeout(() => stop('timeout'), Math.min(timeoutMs, MAX_TIMER_MS));
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();

  child.once('exit', (exitCode) => {
    code = exitCode;
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    const grace = setTimeout(finish, PIPE_GRACE_MS);
    child.once('close', () => {
      clearTimeout(grace);
      void finish();
    });
  });

  async function finish(): Promise<void> {
    if (finished) return;
    finished = true;
    await stopping;
    await endLeftovers(options.file, job, stopReason ? 0 : LEFTOVER_GRACE_MS);
    for (const stream of child.stdio) stream?.destroy();
    lines.end();
    if (failure) reject(failure);
    else {
      settle({ code, stderrTail: stderr.text(), timedOut: stopReason === 'timeout', aborted: stopReason === 'abort' });
    }
  }

  return promise;
}

export type OpenProcessOptions = Pick<ProcessOptions, 'file' | 'args' | 'cwd' | 'env' | 'onLine' | 'secrets'>;

export type OpenProcess = {
  pid: number;
  /** Sends text to the program's input. Does nothing once the input is closed. */
  write(text: string): void;
  /**
   * Closes the input, gives the program `graceMs` to finish by itself, then ends it. Settles once it and
   * everything it started have gone.
   */
  stop(graceMs?: number): Promise<void>;
  /** Settles once the program and everything it started have gone, for whatever reason. `failure` is what `onLine` threw. */
  exited: Promise<{ code: number | null; stderrTail: string; failure?: unknown }>;
};

/** Starts a program whose input stays open, for a conversation in lines. Whoever starts it must stop it. */
export async function openProcess(options: OpenProcessOptions): Promise<OpenProcess> {
  const secrets = (options.secrets ?? []).filter(Boolean).sort((a, b) => b.length - a.length);
  let child: ChildProcessWithoutNullStreams;
  let job: Job | null;
  try {
    ({ child, job } = await start(options.file, options.args, options.cwd, options.env));
  } catch (error) {
    throw new Error(redact(error instanceof Error ? error.message : String(error), secrets));
  }

  const { promise: exited, resolve: settle } = Promise.withResolvers<Awaited<OpenProcess['exited']>>();
  const gone = new Promise<void>((done) => child.once('exit', () => done()));
  let failure: unknown;
  let stopping: Promise<void> | undefined;

  const lines = createLineSplitter(secrets, (line) => {
    if (failure) return;
    try {
      options.onLine(line);
    } catch (error) {
      failure = error ?? new Error('onLine failed.');
      void stop();
    }
  });
  const stderr = createTail(secrets);
  child.stdout.setEncoding('utf8').on('data', lines.push);
  child.stderr.setEncoding('utf8').on('data', stderr.push);
  for (const stream of child.stdio) stream?.on('error', () => {});
  child.on('error', () => {});

  function stop(graceMs = 0): Promise<void> {
    return (stopping ??= end(graceMs));
  }

  async function end(graceMs: number): Promise<void> {
    child.stdin.end();
    if (graceMs > 0) {
      const { promise: late, resolve: expire } = Promise.withResolvers<void>();
      const timer = setTimeout(expire, Math.min(graceMs, MAX_TIMER_MS));
      await Promise.race([gone, late]);
      clearTimeout(timer);
    }
    if (!hasExited(child)) await stopTree(child.pid!).catch(() => void child.kill());
    await exited;
  }

  let finished = false;
  async function finish(): Promise<void> {
    if (finished) return;
    finished = true;
    await endLeftovers(options.file, job, stopping ? 0 : LEFTOVER_GRACE_MS);
    for (const stream of child.stdio) stream?.destroy();
    lines.end();
    settle({ code: child.exitCode, stderrTail: stderr.text(), failure });
  }
  void gone.then(() => {
    const grace = setTimeout(finish, PIPE_GRACE_MS);
    child.once('close', () => {
      clearTimeout(grace);
      void finish();
    });
  });

  return {
    pid: child.pid!,
    write(text) {
      if (child.stdin.writable) child.stdin.write(text);
    },
    stop,
    exited,
  };
}

async function endLeftovers(file: string, job: Job | null, graceMs: number): Promise<void> {
  const count = await job?.end(graceMs);
  if (count && graceMs > 0) console.error(`${basename(file)} left ${count} running ${count === 1 ? 'program' : 'programs'} behind, which the hub ended.`);
}

/**
 * Ends a process and everything it started. Call it only for a process you started that hasn't been
 * seen to exit: Windows reuses PIDs. It can't find children whose own parent has already gone.
 */
export async function stopTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) throw new Error(`${pid} is not a process the hub started.`);
  await new Promise<void>((done, fail) => {
    const options = { windowsHide: true, timeout: TASKKILL_TIMEOUT_MS };
    execFile(systemProgram('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], options, (error, _stdout, stderr) => {
      if (!error || !isRunning(pid)) done();
      else fail(new Error(`Could not stop process ${pid}. ${stderr.trim()}`.trim()));
    });
  });
}

export type ProcessWatcher = {
  /** `from` and `to` are the times just before and after Windows created the process. */
  started(pid: number, from: number, to: number): void;
  ended(pid: number): void;
};

const watchers = new Set<ProcessWatcher>();

/** Reports programs that could outlive a crash of the hub. Returns a function that ends the watching. */
export function watchProcesses(watcher: ProcessWatcher): () => void {
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
}

/** Tells the watchers about a program the hub started just now. Call the result once it has exited. */
export function noteProcess(pid: number, from: number): () => void {
  const to = Date.now();
  for (const watcher of watchers) watcher.started(pid, from, to);
  return () => {
    for (const watcher of watchers) watcher.ended(pid);
  };
}

/** `noteProcess` for a child, from right after `spawn`. */
export function noteChild(child: ChildProcess, from: number): void {
  // Without a PID it never started.
  if (child.pid !== undefined) child.once('exit', noteProcess(child.pid, from));
}

/** Set by a session the hub may have been started from. Owner settings for a product are kept, such as CODEX_API_KEY. */
const SESSION_VARIABLES = /^(CLAUDE.*|ANTHROPIC.*|AGENT_HUB_.*|HUB_TOKEN|AI_AGENT|CODEX_(?!(API_KEY|ACCESS_TOKEN|HOME|CA_CERTIFICATE)$).*)$/i;

/**
 * The environment for an agent: `base` without hub tokens or signs of a parent agent session, then
 * `extra`. An undefined value in `extra` removes that variable.
 */
export function cleanEnv(base: Env, extra: Env = {}): Record<string, string> {
  const kept = Object.entries(base).filter(([name]) => !SESSION_VARIABLES.test(name));
  return mergeEnv(Object.fromEntries(kept), extra);
}

/** Windows ignores case in variable names, so `extra.PATH` must replace `base.Path`. */
function mergeEnv(base: Env, extra: Env): Record<string, string> {
  const replaced = new Set(Object.keys(extra).map((name) => name.toUpperCase()));
  const merged: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && !replaced.has(name.toUpperCase())) merged[name] = value;
  }
  for (const [name, value] of Object.entries(extra)) if (value !== undefined) merged[name] = value;
  return merged;
}

function envValue(env: Env, name: string): string {
  return Object.entries(env).find(([key, value]) => value !== undefined && key.toUpperCase() === name)?.[1] ?? '';
}

export function redact(text: string, secrets: string[]): string {
  return secrets.reduce((result, secret) => (secret ? result.replaceAll(secret, '[redacted]') : result), text);
}

function createLineSplitter(secrets: string[], emit: (line: string) => void) {
  // Cutting a line can split a secret, and the piece left wouldn't be recognised. So one secret's
  // length is kept beyond the limit, then dropped after the whole ones are hidden.
  const margin = secrets[0]?.length ?? 0;
  const limit = MAX_LINE_LENGTH + margin;
  let line = '';
  let cut = false;

  function add(part: string): void {
    const room = limit - line.length;
    if (part.length > room) cut = true;
    line += part.slice(0, room);
  }

  function flush(): void {
    let text = redact(line.endsWith('\r') ? line.slice(0, -1) : line, secrets);
    if (cut) text = text.slice(0, Math.max(0, text.length - margin));
    line = '';
    cut = false;
    emit(text.slice(0, MAX_LINE_LENGTH));
  }

  return {
    push(chunk: string): void {
      let from = 0;
      for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', from)) {
        add(chunk.slice(from, end));
        flush();
        from = end + 1;
      }
      add(chunk.slice(from));
    },
    /** Passes on a last line that has no line ending. */
    end(): void {
      if (line) flush();
    },
  };
}

function createTail(secrets: string[]) {
  let tail = '';
  return {
    push(chunk: string): void {
      // Secrets are hidden before the start is cut. One that is still arriving stays at the end until it is whole.
      tail = redact(tail + chunk, secrets).slice(-MAX_STDERR_BYTES);
    },
    text(): string {
      const bytes = Buffer.from(tail);
      let start = Math.max(0, bytes.length - MAX_STDERR_BYTES);
      // Don't start inside a multi-byte character.
      while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
      return bytes.toString('utf8', start);
    },
  };
}

type Command = { file: string; args: string[]; env: Env; verbatim?: boolean };

async function start(file: string, args: string[], cwd: string, env: Env): Promise<{ child: ChildProcessWithoutNullStreams; job: Job | null }> {
  // Windows reports a missing folder as a missing program.
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`The folder "${cwd}" does not exist.`);
  if ([file, ...args].some((text) => text.includes('\0'))) {
    throw new Error(`Could not start "${basename(file)}": an argument contains a null character.`);
  }
  const command = toCommand(locate(file, env), args, env);
  try {
    const from = Date.now();
    const child = spawn(command.file, command.args, {
      cwd,
      env: command.env,
      windowsHide: true,
      windowsVerbatimArguments: command.verbatim,
    });
    // At once, before it can start another program.
    const job = child.pid === undefined ? null : holdInJob(child.pid);
    noteChild(child, from);
    await new Promise((started, failed) => child.once('spawn', started).once('error', failed));
    return { child, job };
  } catch (error) {
    // Only the code: Node's own messages can quote arguments and variables.
    const code = error instanceof Error && 'code' in error ? String(error.code) : 'unknown error';
    const reason = startFailures[code] ?? `Windows reported ${code}.`;
    throw new Error(`Could not start "${command.file}": ${reason}`);
  }
}

const startFailures: Record<string, string> = {
  ENOENT: 'the file is missing.',
  EACCES: 'Windows refused access to it.',
  EPERM: 'Windows refused access to it.',
  ENAMETOOLONG: 'its arguments are too long.',
  UNKNOWN: 'it is not a program Windows can start.',
};

const DIRECT = ['.exe', '.com'];
const BATCH = ['.cmd', '.bat'];
const STARTABLE = [...DIRECT, ...BATCH];

const extensionOf = (path: string) => extname(path).toLowerCase();

function locate(file: string, env: Env): string {
  if (isAbsolute(file)) {
    if (!isFile(file)) throw new Error(`"${file}" does not exist.`);
    if (!STARTABLE.includes(extensionOf(file))) throw new Error(`"${file}" is not a program Windows can start.`);
    return file;
  }
  // A relative path would depend on the working folder, where an agent can write.
  if (/[\\/:]/.test(file)) throw new Error(`"${file}" must be a full path or a bare name.`);
  const found = findProgram(file, env);
  if (!found) throw new Error(`"${file}" was not found on PATH.`);
  return found;
}

/**
 * Finds a bare command name through PATH and PATHEXT, as a terminal would, but never in the working
 * folder. Skips file types that need another program to run them.
 */
export function findProgram(name: string, env: Env): string | null {
  const pathExt = envValue(env, 'PATHEXT') || STARTABLE.join(';');
  const extensions = pathExt
    .toLowerCase()
    .split(';')
    .filter((extension) => STARTABLE.includes(extension));
  const names = extensions.map((extension) => name + extension);
  if (STARTABLE.includes(extensionOf(name))) names.unshift(name);

  for (const entry of envValue(env, 'PATH').split(';')) {
    const folder = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(folder)) continue;
    const found = names.map((candidate) => join(folder, candidate)).find(isFile);
    if (found) return found;
  }
  return null;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    // Programs from the Microsoft Store are links that can be started but not followed.
    const isLink = lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
    return isLink && /\\WindowsApps\\/i.test(path);
  }
}

function toCommand(path: string, args: string[], env: Env): Command {
  if (!BATCH.includes(extensionOf(path))) return { file: path, args, env };
  return readNpmShim(path, args, env) ?? batchCommand(path, args, env);
}

const SHIM_HEAD = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
`;
const NODE_SHIM_HEAD = `${SHIM_HEAD}
IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" `;
const NODE_SHIM_END = /^((?:--?[\w-]+(?:=[\w.,-]+)? )*) *"%dp0%\\([^"%\n]+)" %\*\n$/;
const PROGRAM_SHIM_END = /^"%dp0%\\([^"%\n]+\.exe)" +%\*\n$/i;

/**
 * npm installs a command as a small .cmd file that starts a script with Node, or an .exe. Starting
 * that target directly passes any argument safely. Returns null unless the whole file is exactly
 * what npm writes, so nothing in it is missed.
 */
function readNpmShim(path: string, args: string[], env: Env): Command | null {
  const text = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
  const folder = dirname(path);
  const target = (relative: string) => {
    const full = resolve(folder, relative);
    if (!isFile(full)) throw new Error(`"${path}" starts "${full}", which does not exist. Install the program again.`);
    return full;
  };

  if (text.startsWith(NODE_SHIM_HEAD)) {
    const [, flags, script] = text.slice(NODE_SHIM_HEAD.length).match(NODE_SHIM_END) ?? [];
    if (!script) return null;
    const besideShim = join(folder, 'node.exe');
    const node = isFile(besideShim) ? besideShim : (findProgram('node.exe', env) ?? process.execPath);
    return { file: node, args: [...(flags?.split(' ').filter(Boolean) ?? []), target(script), ...args], env };
  }
  if (text.startsWith(SHIM_HEAD)) {
    const [, program] = text.slice(SHIM_HEAD.length).match(PROGRAM_SHIM_END) ?? [];
    if (program) return { file: target(program), args, env };
  }
  return null;
}

/** The longest command line cmd.exe accepts is 8,191 characters. The rest is room for the file's own text. */
const MAX_BATCH_COMMAND_LENGTH = 7500;
/**
 * A batch file pastes its arguments into its own text before reading it, so these can end a command
 * or change the argument, depending on how the file uses it. No quoting is safe for every file.
 */
const UNSAFE_IN_BATCH = /["%!^&|<>()\x00-\x1f\x7f]/;

function batchCommand(path: string, args: string[], env: Env): Command {
  if (path.includes('%')) throw new Error(`"${path}" can't be started safely because its path contains "%".`);
  const unsafe = args.findIndex((arg) => UNSAFE_IN_BATCH.test(arg));
  if (unsafe !== -1) {
    throw new Error(
      `"${path}" is a batch file, and argument ${unsafe + 1} can't be passed to it safely. ` +
        'It contains a line break, a control character or one of " % ! ^ & | < > ( ). ' +
        'Use the program or script that the batch file starts instead.',
    );
  }
  const line = [`"${path}"`, ...args.map(quoteForBatch)].join(' ');
  if (line.length > MAX_BATCH_COMMAND_LENGTH) {
    throw new Error(`"${path}" is a batch file, and its arguments are too long for Windows to pass to it.`);
  }
  return {
    file: systemProgram('cmd.exe'),
    // No registry startup commands, no "!" variables, and only the outer quotes removed.
    args: ['/d', '/e:on', '/v:off', '/s', '/c', `"${line}"`],
    // Otherwise cmd.exe looks for the file's programs in the working folder first, where an agent can write.
    env: mergeEnv(env, { NoDefaultCurrentDirectoryInExePath: '1' }),
    verbatim: true,
  };
}

function quoteForBatch(arg: string): string {
  // Backslashes before the closing quote are doubled, or the program would read an escaped quote.
  return /^[\w.:\\/-]+$/.test(arg) ? arg : `"${arg.replace(/\\+$/, '$&$&')}"`;
}

export function systemProgram(name: string): string {
  return join(process.env.SystemRoot || 'C:\\Windows', 'System32', name);
}

function hasExited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}
