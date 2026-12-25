import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrations } from './migrations.ts';

const BUSY_TIMEOUT_MS = 5000;

export interface Db {
  /** For statements. Transactions go through `tx`. */
  sql: DatabaseSync;
  /**
   * Runs `fn` in a transaction and undoes its work if it throws. A nested call joins the outer
   * transaction: nothing is saved until the outermost call finishes.
   */
  tx<T>(fn: () => T): T;
  /** Calls `fn` once the outermost transaction is saved, or never if the work is undone. */
  afterCommit(fn: () => void): void;
  close(): void;
}

export function openDb(path: string): Db {
  mkdirSync(dirname(path), { recursive: true });
  const sql = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS, enableForeignKeyConstraints: true });
  try {
    enableWal(sql);
    const db = wrap(sql);
    migrate(db);
    return db;
  } catch (error) {
    sql.close();
    throw error;
  }
}

/** SQLite skips the busy timeout when two hubs switch a new database to WAL at once, so wait here. */
function enableWal(sql: DatabaseSync): void {
  const SQLITE_BUSY = 5;
  const pauseMs = 20;
  for (let waited = 0; ; waited += pauseMs) {
    try {
      sql.exec('PRAGMA journal_mode = WAL');
      return;
    } catch (error) {
      const busy = error instanceof Error && 'errcode' in error && error.errcode === SQLITE_BUSY;
      if (!busy || waited >= BUSY_TIMEOUT_MS) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pauseMs);
    }
  }
}

function wrap(sql: DatabaseSync): Db {
  let depth = 0;
  let waiting: Array<() => void> = [];
  const ready: Array<() => void> = [];
  let notifying = false;

  function tx<T>(fn: () => T): T {
    const nested = depth > 0;
    const savepoint = `nested_${depth}`;
    const waitingBefore = waiting.length;
    sql.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    depth++;
    let result: T;
    try {
      result = fn();
      if (result instanceof Promise) {
        result.catch(() => {});
        throw new Error('Transaction work must be synchronous.');
      }
      sql.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
    } catch (error) {
      waiting.length = waitingBefore;
      // SQLite ends the transaction itself after some errors, such as a full disk.
      if (sql.isTransaction) sql.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
      throw error;
    } finally {
      depth--;
    }
    if (!nested) {
      ready.push(...waiting);
      waiting = [];
      notify();
    }
    return result;
  }

  /** Callbacks may start new transactions; theirs join the end of the queue, which keeps commit order. */
  function notify(): void {
    if (notifying) return;
    notifying = true;
    for (let fn = ready.shift(); fn; fn = ready.shift()) {
      try {
        fn();
      } catch (error) {
        console.error('After-commit callback failed:', error);
      }
    }
    notifying = false;
  }

  return {
    sql,
    tx,
    afterCommit(fn) {
      if (depth === 0) throw new Error('afterCommit must be called inside a transaction.');
      waiting.push(fn);
    },
    close() {
      if (sql.isOpen) sql.close();
    },
  };
}

function migrate(db: Db): void {
  db.tx(() => {
    const version = Number(db.sql.prepare('PRAGMA user_version').get()?.user_version);
    if (version > migrations.length) {
      throw new Error('This database was created by a newer version of Agent Hub. Update Agent Hub to open it.');
    }
    if (version === migrations.length) return;
    for (const migration of migrations.slice(version)) db.sql.exec(migration);
    db.sql.exec(`PRAGMA user_version = ${migrations.length}`);
  });
}
