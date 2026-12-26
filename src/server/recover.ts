import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runProcess, stopTree, systemProgram, watchProcesses } from './adapters/process.ts';
import type { Db } from './db.ts';

/**
 * What a crash leaves outside the database. Each module puts its own records right when it starts:
 * the terminal and approvals end their runs, the scheduler ends turns, the folder and notes finish saves.
 */

/** A killed hub's lock goes with it, but Windows can take a moment. */
const LOCK_TIMEOUT_MS = 3000;
const ASK_TIMEOUT_MS = 20_000;
/** Between the clock Node reads and the one Windows puts on processes. */
const CLOCK_SLACK_MS = 50;

/**
 * Keeps the data folder for one hub. A second one, on another port, would take the first one's agents
 * for leftovers. Windows frees the lock when the hub ends, however it ends.
 */
export function lockData(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true });
  const lock = new DatabaseSync(join(dataDir, 'hub.lock'), { timeout: LOCK_TIMEOUT_MS });
  try {
    lock.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();
    const SQLITE_BUSY = 5;
    if (!(error instanceof Error && 'errcode' in error && error.errcode === SQLITE_BUSY)) throw error;
    throw new Error(`Another Agent Hub already uses the data folder "${dataDir}". Use that one, or set AGENT_HUB_DATA to a different folder.`);
  }
  return () => lock.close();
}

/** How often the record says that its programs still run. */
const SEEN_EVERY_MS = 2000;
/** A program behind a `.cmd` file starts within this time. */
const FIRST_SEEN_MS = 300;

export type Running = { pid: number; parent: number; startedAt: number };
type Recorded = { pid: number; from: number; to: number; seenAt: number };

/**
 * Ends programs that a crashed hub left running, then keeps a record of new ones. Call it before
 * anything starts: a leftover agent could still edit the project. Returns a function that ends the record.
 *
 * Windows ends the programs the hub started itself together with the hub, but not those that they
 * started, such as the real agent behind a `.cmd` file.
 */
export async function trackProcesses(db: Db, { list = askWindows, stop = stopTree } = {}): Promise<() => void> {
  const remove = db.sql.prepare('DELETE FROM processes WHERE pid = ?');
  const insert = db.sql.prepare('INSERT INTO processes (pid, started_from, started_to, seen_at) VALUES (?, ?, ?, ?)');
  const seen = db.sql.prepare('UPDATE processes SET seen_at = ? WHERE pid = ?');
  const recorded = db.sql.prepare('SELECT pid, started_from AS "from", started_to AS "to", seen_at AS seenAt FROM processes').all() as Recorded[];
  if (recorded.length > 0) {
    // What can't be stopped now stays on record for the next start.
    const report = (error: unknown) => console.error('Stopping programs left by the last run failed:', error);
    const running = await list(recorded.map(({ pid }) => pid)).catch(report);
    for (const entry of running ? recorded : []) {
      try {
        for (const { pid } of leftovers(entry, running!)) await stop(pid);
        remove.run(entry.pid);
      } catch (error) {
        report(error);
      }
    }
  }

  const attempt = (run: () => void) => {
    try {
      run();
    } catch (error) {
      console.error('Recording a running program failed:', error);
    }
  };
  const live = new Map<number, NodeJS.Timeout>();
  const markSeen = (pids: Iterable<number>) => attempt(() => db.tx(() => {
    for (const pid of pids) seen.run(Date.now(), pid);
  }));
  const timer = setInterval(() => live.size > 0 && markSeen(live.keys()), SEEN_EVERY_MS);
  timer.unref();
  const unwatch = watchProcesses({
    started(pid, from, to) {
      clearTimeout(live.get(pid));
      live.set(pid, setTimeout(() => markSeen([pid]), FIRST_SEEN_MS).unref());
      attempt(() => {
        remove.run(pid);
        insert.run(pid, from, to, to);
      });
    },
    ended(pid) {
      clearTimeout(live.get(pid));
      live.delete(pid);
      attempt(() => remove.run(pid));
    },
  });
  return () => {
    unwatch();
    clearInterval(timer);
    for (const first of live.values()) clearTimeout(first);
  };
}

/** Windows reuses PIDs, so the times decide whether a program is the recorded one or a child of it. */
function leftovers({ pid, from, to, seenAt }: Recorded, running: Running[]): Running[] {
  const itself = running.filter((other) => other.pid === pid && other.startedAt >= from - CLOCK_SLACK_MS && other.startedAt <= to + CLOCK_SLACK_MS);
  if (itself.length > 0) return itself;
  // Until `seenAt` the PID was the recorded program's, so what it started before then belongs to the hub.
  return running.filter((other) => other.parent === pid && other.startedAt >= from - CLOCK_SLACK_MS && other.startedAt <= seenAt);
}

/** Those of these processes that still run, and the children of any of them. Leaves out what Windows hides. */
async function askWindows(pids: number[]): Promise<Running[]> {
  const running: Running[] = [];
  const filter = pids.map((pid) => `ProcessId=${Number(pid)} OR ParentProcessId=${Number(pid)}`).join(' OR ');
  const script = `Get-CimInstance Win32_Process -Filter '${filter}' -ErrorAction Stop |
    Where-Object CreationDate | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())" }`;
  const { code, stderrTail } = await runProcess({
    file: systemProgram(join('WindowsPowerShell', 'v1.0', 'powershell.exe')),
    args: ['-NoProfile', '-NonInteractive', '-Command', script],
    cwd: systemProgram(''),
    env: process.env,
    timeoutMs: ASK_TIMEOUT_MS,
    onLine(line) {
      const [pid, parent, startedAt] = line.trim().split(' ').map(Number);
      if (pid && parent !== undefined && startedAt) running.push({ pid, parent, startedAt });
    },
  });
  if (code !== 0) throw new Error(`Windows didn't list the running programs. ${stderrTail.trim()}`);
  return running;
}
