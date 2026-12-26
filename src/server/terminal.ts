import { statSync } from 'node:fs';
import type { Socket } from 'node:net';
import { extname, isAbsolute, join } from 'node:path';
import type { Worker } from 'node:worker_threads';
import { spawn, type IPty } from 'node-pty';
import { HubError, type RunStatus } from '../shared/types.ts';
import { cleanEnv, noteProcess, redact, stopTree, type Env } from './adapters/process.ts';
import type { Ctx } from './rooms.ts';

export type Run = {
  id: string;
  roomId: string;
  agentId: string;
  command: string;
  cwd: string;
  background: boolean;
  status: RunStatus;
  /** Null until the command exits by itself, and if it was stopped, interrupted or never started. */
  exitCode: number | null;
  /** Size of the stored output. */
  outputBytes: number;
  /** True once the command printed more than is stored. */
  outputTruncated: boolean;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
};

export type Shell = 'cmd' | 'powershell';
export type Size = { cols: number; rows: number };

type NewRun = {
  roomId: string;
  agentId: string;
  /** The text shown to the owner and the other agents. */
  command: string;
  cwd: string;
  background?: boolean;
  size?: Size;
};

/**
 * Runs a program directly. No shell reads the arguments, and `command` is only shown. For commands
 * on the safe list. `argv` starts with the full path of an .exe or .com file.
 */
export type ProgramRun = NewRun & {
  argv: string[];
  /** Replaces the hub's own environment. Hub tokens are removed either way. */
  env?: Env;
  shell?: undefined;
};

/** Runs `command` in a shell, exactly as written. Only for a command the owner always allows. */
export type ShellRun = NewRun & { shell: Shell; argv?: undefined };

/**
 * Runs a stored command, exactly as written, in its stored folder. It must be waiting for approval,
 * and its approval must be recorded as approved for the same text and folder. It can run only once.
 */
export type ApprovedRun = { runId: string; shell: Shell; size?: Size };

export type RunOutput = {
  run: Run;
  /** Where `text` starts. Up to 3 bytes before the requested offset if that was inside a character. */
  from: number;
  /** Where to read next. All stored output has been read when it equals `run.outputBytes`. */
  next: number;
  /** As printed, with colours and other control codes. Remove those before showing it outside a terminal. */
  text: string;
};

export type Terminal = {
  /**
   * Returns once the command is running; `run.updated` tells when it ends. A refused request throws a
   * HubError and changes nothing. If Windows can't start the program, the run ends without an exit
   * code, its output says why, and this throws.
   */
  start(run: ProgramRun | ShellRun | ApprovedRun): Run;
  /** Returns up to 256 KB of output. */
  read(runId: string, from?: number): RunOutput;
  /** Sends key presses. Enter is `\r` and Ctrl+C is `\x03`. */
  write(runId: string, text: string): void;
  /** Does nothing if the command has ended. */
  resize(runId: string, cols: number, rows: number): void;
  /** Resolves when the command and everything it started have ended. A finished command keeps its result. */
  stop(runId: string): Promise<Run>;
  /** Ends every running command as interrupted, and refuses new ones. Call it before closing the database. */
  close(): Promise<void>;
};

export const MAX_OUTPUT_BYTES = 5 * 1024 * 1024;
const READ_BYTES = 256 * 1024;
/** Output is stored in parts of this size, so reading a little doesn't load everything. */
const PART_BYTES = 64 * 1024;
const DEFAULT_SIZE: Size = { cols: 120, rows: 30 };
const MAX_SIZE = 1000;

/** Quiet output is saved almost at once, and busy output four times a second. */
const SAVE_SOON_MS = 20;
const SAVE_EVERY_MS = 250;
const SAVE_RETRY_MS = 1000;

/** After a command exits, its terminal closes by itself unless another program still uses it. */
const LEFTOVER_QUIET_MS = 1000;
const LEFTOVER_MAX_MS = 5000;
/** Windows gives programs 5 seconds to end when their terminal closes. */
const CLOSE_TIMEOUT_MS = 6000;

/** Windows limits, in characters. */
const MAX_COMMAND_LINE = 32_766;
const MAX_CMD_LINE = 8191;

const RUN_COLUMNS = `id, room_id AS roomId, agent_id AS agentId, command, cwd, background, status, exit_code AS exitCode,
  output_bytes AS outputBytes, output_truncated AS outputTruncated, created_at AS createdAt, started_at AS startedAt,
  ended_at AS endedAt`;

type Live = {
  pid: number;
  write(text: string): void;
  resize(size: Size): void;
  /** Resolves when the command has ended and is recorded. */
  end(as: 'stopped' | 'interrupted'): Promise<void>;
};

/**
 * Runs commands, each in a terminal of its own. `secrets` returns the hub tokens in use now, which are
 * hidden in output. Commands left over from a hub that crashed are marked as interrupted.
 */
export function createTerminal(ctx: Ctx & { secrets?: () => string[]; env?: Env }): Terminal {
  const { db, events, now, newId, secrets = () => [], env: hubEnv = process.env } = ctx;
  const selectRun = db.sql.prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ?`);
  const selectRunning = db.sql.prepare("SELECT id FROM runs WHERE status = 'running' ORDER BY rowid");
  const selectApproved = db.sql.prepare(`
    SELECT 1 FROM approvals JOIN runs ON runs.id = approvals.run_id
    WHERE runs.id = ? AND approvals.status = 'approved' AND approvals.command = runs.command AND approvals.cwd = runs.cwd`);
  const insertRun = db.sql.prepare(`
    INSERT INTO runs (id, room_id, agent_id, command, cwd, background, status, created_at, started_at)
    VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?)`);
  const startWaiting = db.sql.prepare(
    "UPDATE runs SET status = 'running', started_at = ? WHERE id = ? AND status = 'awaiting_approval'",
  );
  const updatePid = db.sql.prepare('UPDATE runs SET pid = ?, pid_started_at = ? WHERE id = ?');
  const updateOutput = db.sql.prepare('UPDATE runs SET output_bytes = ?, output_truncated = ? WHERE id = ?');
  const updateEnded = db.sql.prepare('UPDATE runs SET status = ?, exit_code = ?, ended_at = ? WHERE id = ?');
  const insertOutput = db.sql.prepare('INSERT INTO run_output (run_id, start, data) VALUES (?, ?, ?)');
  const selectOutput = db.sql.prepare(`
    SELECT start, data FROM run_output WHERE run_id = ?1
      AND start >= (SELECT max(start) FROM run_output WHERE run_id = ?1 AND start <= ?2)
    ORDER BY start`);

  const live = new Map<string, Live>();
  let closing = false;

  db.tx(() => {
    for (const { id } of selectRunning.all()) finish(String(id), 'interrupted', null);
  });

  function get(runId: string): Run {
    const row = selectRun.get(runId);
    if (!row) throw new HubError('not_found', `There is no command run "${runId}".`);
    return { ...row, background: row.background === 1, outputTruncated: row.outputTruncated === 1 } as Run;
  }

  function changed(runId: string, type: 'run.created' | 'run.updated' = 'run.updated'): Run {
    const run = get(runId);
    events.append(run.roomId, type, { run });
    return run;
  }

  function finish(runId: string, status: RunStatus, exitCode: number | null): void {
    updateEnded.run(status, exitCode, now(), runId);
    changed(runId);
  }

  function start(request: ProgramRun | ShellRun | ApprovedRun): Run {
    if (closing) throw new HubError('conflict', 'The hub is stopping, so it starts no new commands.');
    const size = checkSize(request.size ?? DEFAULT_SIZE);
    if ('runId' in request) {
      const { runId, shell } = request;
      const { command, cwd, status } = get(runId);
      if (status !== 'awaiting_approval') throw new HubError('conflict', `This command can't be started. Its status is "${status}".`);
      if (!selectApproved.get(runId)) throw new HubError('conflict', "The owner hasn't approved this command.");
      const program = shellProgram(shell, command, cwd);
      return launch(runId, program, { cwd, size, env: hubEnv }, () => {
        if (startWaiting.run(now(), runId).changes === 0) throw new HubError('conflict', 'This command was already started.');
        changed(runId);
      });
    }

    const { roomId, agentId, command, cwd, background = false } = request;
    const program = request.shell ? shellProgram(request.shell, command, cwd) : directProgram(request.argv);
    const env = (!request.shell && request.env) || hubEnv;
    const runId = newId();
    return launch(runId, program, { cwd, size, env }, () => {
      insertRun.run(runId, roomId, agentId, command, cwd, background ? 1 : 0, now(), now());
      changed(runId, 'run.created');
    });
  }

  function launch(runId: string, program: Program, options: { cwd: string; size: Size; env: Env }, record: () => void): Run {
    checkFolder(options.cwd);
    // Undoing the caller's transaction would leave a running command without a record.
    if (db.sql.isTransaction) throw new Error("A command can't be started inside a transaction.");
    // Saved first: after a crash, a command that may have started must not look as if it hadn't.
    db.tx(record);
    let command: Live;
    try {
      command = follow(runId, program, { ...options, env: commandEnv(options.env, secrets()) });
    } catch (error) {
      const message = redact(`Could not start "${program.file}": ${error instanceof Error ? error.message : error}`, secrets());
      db.tx(() => {
        const data = Buffer.from(message);
        insertOutput.run(runId, 0, data);
        updateOutput.run(data.length, 0, runId);
        events.append(get(runId).roomId, 'run.output', { runId, from: 0, to: data.length });
        finish(runId, 'exited', null);
      });
      throw new HubError('invalid', message);
    }
    live.set(runId, command);
    updatePid.run(command.pid, now(), runId);
    return get(runId);
  }

  /** Starts the program, saves its output and records how it ends. */
  function follow(runId: string, program: Program, options: { cwd: string; size: Size; env: Record<string, string> }): Live {
    const { roomId } = get(runId);
    const { promise: done, resolve: settle } = Promise.withResolvers<void>();
    let ending: 'stopped' | 'interrupted' | undefined;
    let exitCode: number | undefined;
    let closed = false;
    const leftoverTimers: NodeJS.Timeout[] = [];

    let unsaved: string[] = [];
    let unsavedLength = 0;
    /** The end of the output so far, if it could be the start of a secret. */
    let held = '';
    let stored = 0;
    let overflow = false;
    let truncated = false;
    let saveTimer: NodeJS.Timeout | undefined;
    let savedAt = -Infinity;

    const terminal = openTerminal(program, options, {
      onData(text) {
        // Everything is read, even when it isn't kept, or the command would wait for ever.
        if (exitCode !== undefined) leftoverTimers[0]?.refresh();
        if (truncated || overflow) return;
        unsaved.push(text);
        unsavedLength += text.length;
        // A character takes at least one byte, so the rest can't fit.
        overflow = stored + unsavedLength > MAX_OUTPUT_BYTES;
        saveSoon();
      },
      onExit(code) {
        exitCode = code;
        leftoverTimers.push(
          setTimeout(terminal.close, LEFTOVER_QUIET_MS),
          setTimeout(terminal.close, LEFTOVER_MAX_MS),
          setTimeout(terminal.destroy, LEFTOVER_MAX_MS + CLOSE_TIMEOUT_MS),
        );
        conclude();
      },
      onClose() {
        closed = true;
        conclude();
      },
    });

    function saveSoon(): void {
      saveTimer ??= setTimeout(() => {
        saveTimer = undefined;
        try {
          save();
        } catch (error) {
          console.error(`Saving the output of command run ${runId} failed:`, error);
          saveTimer = setTimeout(() => {
            saveTimer = undefined;
            saveSoon();
          }, SAVE_RETRY_MS);
        }
      }, Math.max(SAVE_SOON_MS, savedAt + SAVE_EVERY_MS - performance.now()));
    }

    /** Saves new output together with its event and `ended`. If it throws, nothing is lost. */
    function save(ended?: () => void): void {
      savedAt = performance.now();
      const known = secrets();
      const text = redact(held + unsaved.join(''), known);
      const partial = partialSecretLength(text, known);
      const keep = ended && !overflow ? 0 : partial;
      let data: Buffer = Buffer.from(text.slice(0, text.length - keep));
      const room = MAX_OUTPUT_BYTES - stored;
      const cut = !truncated && (overflow || data.length > room);
      if (data.length > room) data = data.subarray(0, characterStart(data, room));

      const end = stored + data.length;
      db.tx(() => {
        for (let from = 0; from < data.length; ) {
          const to = characterStart(data, from + PART_BYTES);
          insertOutput.run(runId, stored + from, data.subarray(from, to));
          from = to;
        }
        if (data.length > 0 || cut) updateOutput.run(end, truncated || cut ? 1 : 0, runId);
        if (data.length > 0) events.append(roomId, 'run.output', { runId, from: stored, to: end });
        if (ended) ended();
        else if (cut) changed(runId);
      });
      stored = end;
      truncated ||= cut;
      held = truncated ? '' : text.slice(text.length - keep);
      unsaved = [];
      unsavedLength = held.length;
    }

    /** The command is finished when it has exited and its terminal has delivered the last output. */
    function conclude(): void {
      if (exitCode === undefined || !closed) return;
      leftoverTimers.forEach(clearTimeout);
      clearTimeout(saveTimer);
      terminal.release();
      live.delete(runId);
      try {
        save(() => finish(runId, ending ?? 'exited', ending ? null : exitCode!));
      } catch (error) {
        // The next start of the hub marks it as interrupted.
        console.error(`Recording the end of command run ${runId} failed:`, error);
      }
      settle();
    }

    return {
      pid: terminal.pid,
      write(text) {
        // What was typed should appear at once.
        savedAt = -Infinity;
        terminal.write(text);
      },
      resize(size) {
        if (exitCode === undefined) terminal.resize(size);
      },
      end(as) {
        if (exitCode !== undefined) terminal.close();
        else if (!ending) {
          ending = as;
          // Its exit hasn't been seen, so the PID is still the command's own.
          stopTree(terminal.pid)
            .catch((error: unknown) => {
              console.error(`Stopping command run ${runId} failed, so its terminal is closed:`, error);
            })
            // This also ends programs whose parent had already gone.
            .finally(terminal.close);
        }
        return done;
      },
    };
  }

  return {
    start,
    read(runId, from = 0) {
      if (!Number.isInteger(from) || from < 0) throw new HubError('invalid', 'The offset must be a whole number of bytes, 0 or more.');
      const run = get(runId);
      const parts: Uint8Array[] = [];
      let start = 0;
      let length = 0;
      if (from < run.outputBytes) {
        for (const row of selectOutput.iterate(runId, from)) {
          if (parts.length === 0) start = Number(row.start);
          const data = row.data as Uint8Array;
          parts.push(data);
          length += data.length;
          if (start + length >= from + READ_BYTES) break;
        }
      } else {
        start = run.outputBytes;
      }
      const bytes = Buffer.concat(parts);
      const first = characterStart(bytes, from - start);
      const last = characterStart(bytes, first + READ_BYTES);
      return { run, from: start + first, next: start + last, text: bytes.toString('utf8', first, last) };
    },
    write(runId, text) {
      const command = live.get(runId);
      if (!command) throw new HubError('conflict', `This command isn't running. Its status is "${get(runId).status}".`);
      command.write(text);
    },
    resize(runId, cols, rows) {
      const size = checkSize({ cols, rows });
      const command = live.get(runId);
      if (command) command.resize(size);
      else get(runId);
    },
    async stop(runId) {
      const { status } = get(runId);
      if (status === 'awaiting_approval') throw new HubError('conflict', "This command hasn't started.");
      await live.get(runId)?.end('stopped');
      return get(runId);
    },
    async close() {
      closing = true;
      await Promise.all([...live.values()].map((command) => command.end('interrupted')));
    },
  };
}

function checkSize({ cols, rows }: Size): Size {
  const valid = [cols, rows].every((value) => Number.isInteger(value) && value >= 1 && value <= MAX_SIZE);
  if (!valid) throw new HubError('invalid', `The terminal size must be whole numbers from 1 to ${MAX_SIZE}.`);
  return { cols, rows };
}

function checkFolder(cwd: string): void {
  if (!isAbsolute(cwd)) throw new HubError('invalid', `The folder "${cwd}" must be a full path.`);
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new HubError('invalid', `The folder "${cwd}" does not exist.`);
}

/** `args` is the exact text that follows the program on its command line. */
type Program = { file: string; args: string };

function directProgram(argv: string[]): Program {
  const [file = '', ...args] = argv;
  if (!isAbsolute(file) || !['.exe', '.com'].includes(extname(file).toLowerCase())) {
    throw new HubError('invalid', `"${file}" must be the full path of an .exe or .com file.`);
  }
  // Microsoft Store programs are links that can be started but not followed.
  if (!statSync(file, { throwIfNoEntry: false }) && !/\\WindowsApps\\/i.test(file)) {
    throw new HubError('invalid', `"${file}" does not exist.`);
  }
  return checkProgram({ file, args: args.map(quoteArgument).join(' ') });
}

function shellProgram(shell: Shell, text: string, cwd: string): Program {
  if (!text.trim()) throw new HubError('invalid', 'The command is empty.');
  const system = join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  if (shell === 'powershell') {
    // Encoded, so nothing between here and PowerShell can read the text differently.
    const encoded = Buffer.from(text, 'utf16le').toString('base64');
    const file = join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return checkProgram({ file, args: `-NoLogo -NoProfile -EncodedCommand ${encoded}` });
  }
  if (/[\r\n]/.test(text)) throw new HubError('invalid', 'cmd runs only the first line of a command. Use one line, or PowerShell.');
  // It would run the command in the Windows folder instead.
  if (/^[\\/]{2}/.test(cwd)) throw new HubError('invalid', `cmd can't run in a network folder such as "${cwd}". Use PowerShell.`);
  // No registry startup commands, no "!" variables, and only the outer quotes removed.
  const program = checkProgram({ file: join(system, 'cmd.exe'), args: `/d /e:on /v:off /s /c "${text}"` });
  if (program.file.length + program.args.length + 1 > MAX_CMD_LINE) throw new HubError('invalid', 'The command is too long for cmd.');
  return program;
}

function checkProgram(program: Program): Program {
  if (program.args.includes('\0')) throw new HubError('invalid', 'The command contains a null character.');
  if (program.file.length + program.args.length + 3 > MAX_COMMAND_LINE) {
    throw new HubError('invalid', 'The command is too long for Windows.');
  }
  return program;
}

/** The form every C runtime reads back unchanged. node-pty's own version splits an argument such as `"a b"`. */
function quoteArgument(arg: string): string {
  if (arg && !/[\s"]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&')}"`;
}

/** Hub tokens are removed by name, and by value in case one was set under another name. */
function commandEnv(base: Env, secrets: string[]): Record<string, string> {
  const entries = Object.entries(cleanEnv(base)).filter(([, value]) => !secrets.some((secret) => secret && value.includes(secret)));
  // A pager waits for keys that no agent can press.
  return { ...Object.fromEntries(entries.filter(([name]) => name.toUpperCase() !== 'GIT_PAGER')), GIT_PAGER: 'cat' };
}

/** How much of the end of `text` could be the start of a secret that is still arriving. */
function partialSecretLength(text: string, secrets: string[]): number {
  let longest = 0;
  for (const secret of secrets) {
    for (let length = Math.min(secret.length - 1, text.length); length > longest; length--) {
      if (text.endsWith(secret.slice(0, length))) longest = length;
    }
  }
  return longest;
}

/** The start of the character that contains byte `at`, or the end of `bytes` if `at` is past it. */
function characterStart(bytes: Uint8Array, at: number): number {
  if (at >= bytes.length) return bytes.length;
  while (at > 0 && (bytes[at]! & 0xc0) === 0x80) at--;
  return at;
}

type TerminalEvents = {
  onData(text: string): void;
  /** The program has exited. Its last output may still be on its way. */
  onExit(code: number): void;
  /** All output has been delivered. */
  onClose(): void;
};

/** Parts of node-pty's Windows terminal that its public interface lacks. Checked with version 1.1.0. */
type PtyInternals = {
  _agent: {
    _$onProcessExit(code: number): void;
    inSocket: Socket;
    outSocket: Socket;
    _conoutSocketWorker: { _worker: Worker };
  };
};

/** The console asks what kind of terminal it is in, and starts nothing for 3 seconds without an answer. */
const CONSOLE_QUESTION = '\x1b[c';
const CONSOLE_ANSWER = '\x1b[?61c';
/** The question comes within the first few characters. */
const GREETING_LENGTH = 64;

/** Workers of terminals that opened. */
const knownWorkers = new WeakSet<Worker>();

/**
 * Opens a ConPTY through node-pty. It uses the console that comes with node-pty, because with the one
 * in Windows, node-pty leaves a conhost.exe running after every command and can't tell when output ends.
 */
function openTerminal(program: Program, options: { cwd: string; size: Size; env: Record<string, string> }, on: TerminalEvents) {
  let pty: IPty;
  let ended: () => void;
  try {
    const { cwd, env, size } = options;
    const from = Date.now();
    pty = spawn(program.file, program.args, { cwd, env, ...size, useConptyDll: true });
    ended = noteProcess(pty.pid, from);
  } catch (error) {
    endFailedWorker();
    throw error;
  }
  const { _agent: agent } = pty as IPty & PtyInternals;
  const worker = agent._conoutSocketWorker._worker;
  knownWorkers.add(worker);

  // Without listeners, a pipe that breaks while a command ends would stop the hub.
  for (const source of [agent.inSocket, agent.outSocket, worker]) source.on('error', () => {});

  /** Text typed before the console had its answer. Undefined after that. */
  let early: string[] | undefined = [];
  let greeting = '';
  function greet(text: string): void {
    greeting += text;
    const asked = greeting.includes(CONSOLE_QUESTION);
    if (!asked && greeting.length < GREETING_LENGTH) return;
    if (asked) pty.write(CONSOLE_ANSWER);
    for (const typed of early ?? []) pty.write(typed);
    early = undefined;
    // The question isn't passed on, because a viewer's terminal would answer it again, as typed text.
    on.onData(greeting.replace(CONSOLE_QUESTION, ''));
  }
  pty.onData((text) => (early ? greet(text) : on.onData(text)));

  const { _$onProcessExit: exited } = agent;
  agent._$onProcessExit = (code) => {
    exited.call(agent, code);
    ended();
    // Windows exit codes have no sign.
    on.onExit(code >>> 0);
  };
  agent.outSocket.once('close', () => {
    if (early && greeting) on.onData(greeting);
    on.onClose();
  });

  return {
    pid: pty.pid,
    write(text: string): void {
      if (early) early.push(text);
      else pty.write(text);
    },
    resize: ({ cols, rows }: Size) => pty.resize(cols, rows),
    /** Closes the terminal, as closing its window would. Windows then ends every program still in it. */
    close: () => void agent.inSocket.destroy(),
    /** Gives up on output that never ends. */
    destroy: () => void agent.outSocket.destroy(),
    /** Frees what node-pty keeps after the terminal has closed. */
    release(): void {
      agent.inSocket.destroy();
      void worker.terminate();
    },
  };
}

/**
 * If Windows refuses to start a program, node-pty throws but its worker stays, which would keep the hub
 * from exiting. Ending the worker before it is connected would crash the hub, so this waits a second.
 */
function endFailedWorker(): void {
  const onWorker = (worker: Worker) => {
    if (!knownWorkers.has(worker)) setTimeout(() => void worker.terminate(), 1000);
  };
  // Node announces new workers just after the current code finishes.
  process.on('worker', onWorker);
  setImmediate(() => process.off('worker', onWorker));
}
