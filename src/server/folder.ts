import { createHash } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { appendFile, copyFile, lstat, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { HubError, noteFiles, type Agent, type HookChange, type Note, type NoteFile, type Task } from '../shared/types.ts';
import type { Env } from './adapters/process.ts';
import {
  findRepo, gitOutside, openGit, readGitSettings, readStatus, replaceFile, replaceIndex, restoreGitSettings, unfinishedOperation,
  whyNeverCommitted, type Git, type GitSettings, type Repo,
} from './git.ts';
import { hideCredentials, sortGitChanges } from './git-changes.ts';
import { createMessages } from './messages.ts';
import { createNotes, noteEntry } from './notes.ts';
import { checkText, createRooms, type Ctx } from './rooms.ts';
import type { Waiting } from './router.ts';
import { createTasks } from './tasks.ts';
import { compareToolFiles, describeChange, isGitFile, isSame, isToolFile, keepCopy, putToolFiles, readToolFiles, type ToolFileChange, type ToolFiles } from './tool-files.ts';

export type Turn = {
  /** Rises with every turn, across all rooms. */
  turn: number;
  roomId: string;
  agentId: string;
  /** Null if the agent only answers a message. */
  taskId: string | null;
  since: number;
  /** The agent's time is over and the hub is saving its work. */
  ending: boolean;
};
export type LeftOut = { path: string; reason: string };
export type Saved = {
  /** Missing if nothing changed. */
  commit?: string;
  /** Files that stay in the folder but are never committed. */
  leftOut: LeftOut[];
  /** What the agent did to git, hooks or the shared notes that the owner should know about. */
  notices: string[];
  /** Files taken out of the turn's work until the owner decides. */
  held?: string[];
};
export type OpenFolder = { root: string; branch: string; startBranch: string };
export type MergeResult = {
  ok: boolean;
  reason?: string;
  commit?: string;
  unfinished?: { id: string; title: string; status: Task['status'] }[];
};
export type TaskDiff = {
  commits: { commit: string; turn: number; agentId: string; summary: string; at: number }[];
  text: string;
  /** The text was cut at the size limit. */
  cut: boolean;
};

export type FolderOptions = {
  /** Who goes next, and whose passes go up because of it: the router's `nextTurn`. By default, whoever asked first. */
  order?: (queue: Waiting[]) => { agentId: string; passed: string[] } | null;
  /**
   * Stops an agent whose time ran out, and settles once it can't change files any more. It must not wait
   * for a call to this module.
   */
  stopAgent?: (agentId: string, turn: number) => Promise<void>;
  /** For git. The hub's own by default. */
  env?: Env;
};

export type Folder = {
  /** Checks the project folder and puts it on the room's branch. Does nothing if the room's folder is open. */
  open(roomId: string): Promise<OpenFolder>;
  isOpen(roomId: string): boolean;
  /** Ends the room's use of the folder and, if nothing is in the way, goes back to the branch the owner started from. */
  close(roomId: string): Promise<{ branch: string; reason?: string }>;
  /** Asks for the turn, without a task only to answer a message. `waitingFor` is an agent id, or 'user' while the room is paused. A message tells the agent when its turn starts. */
  take(agentId: string, taskId: string | null): Promise<{ turn: number } | { waitingFor: string }>;
  /** Commits the agent's changes and passes the turn on. Refused if git needs something from the agent first. */
  end(turn: number, summary: string): Promise<Saved>;
  /** Asks the owner to put a hook or tool setting in place, without writing it. `path` starts at the project folder. */
  proposeHook(turn: number, path: string, content: string): Promise<void>;
  /** Leaves the queue. If the agent has the turn, its work is saved as unfinished and the turn passes on. */
  release(agentId: string): Promise<void>;
  /** Refuses with `stale_lease` unless this agent has this turn now. */
  check(agentId: string, turn: number): void;
  holder(roomId: string): Turn | undefined;
  /** Oldest first. */
  waiting(roomId: string): Waiting[];
  /** Ends every turn whose task is no longer held, or whose agent has stopped answering. Call it from time to time, after the tasks' own `expire`. */
  expire(): Promise<void>;
  /** Gives the turn to the next agent if it is free. Call it after the owner resumes the room. */
  next(roomId: string): Promise<void>;
  /** Commits what changed outside a turn as the owner's, then resumes a room that was paused for it. */
  keep(roomId: string): Promise<Saved>;
  /** Whether git leaves the shared notes out, so that they stay on this PC. */
  notesStayHere(roomId: string): Promise<boolean>;
  /** For every room in the project. Refused if git already has the notes, because it would go on following them. */
  setNotesStayHere(roomId: string, stay: boolean): Promise<void>;
  diff(taskId: string, maxBytes?: number): Promise<TaskDiff>;
  /** The task's latest commit, for submitting work that needed no further change. */
  commitOf(taskId: string): string | undefined;
  /** Merges into the branch the owner started from. For the owner only; the caller checks that. */
  merge(roomId: string, options?: { evenIfUnfinished?: boolean }): Promise<MergeResult>;
  /** Changes to files that can start programs which still wait for the owner, or for the folder. Oldest first. */
  hookChanges(roomId: string): HookChange[];
  /**
   * For the owner only; the caller checks that. A kept change goes into the folder and is committed in its agent's
   * name, at once or when the current turn ends.
   */
  decideHookChange(id: string, decision: 'keep' | 'discard', reason?: string): Promise<HookChange>;
  /** Finishes what a crash interrupted. Call it once when the hub starts, before agents connect. */
  recover(): Promise<void>;
};

/** How long an agent has to claim the task it was given the turn for. */
const CLAIM_MS = 5 * 60 * 1000;
const MAX_SUMMARY_KB = 16;
const MAX_DIFF_BYTES = 200 * 1024;
const STAGING_MS = 10 * 60 * 1000;
/** Larger files aren't searched for tokens. */
const MAX_SEARCHED_BYTES = 256 * 1024;
const MAX_LISTED = 50;
const HUB = { name: 'Agent Hub', email: 'hub@agent-hub.invalid' };

type Row = Repo & {
  roomId: string;
  status: 'opening' | 'open' | 'closed';
  rootKey: string;
  branch: string;
  startBranch: string;
  lastCommit: string;
  pending: Pending | null;
  indexStale: boolean;
  pausedFor: string | null;
};
type TurnRow = {
  id: number; roomId: string; agentId: string; taskId: string | null; status: string; turn: number | null; passes: number;
  base: string | null; since: number; startedAt: number | null;
};
/** Commits that exist, written down before any branch moves, so a crash can neither lose nor repeat them. */
type Pending = {
  save: { target: string; from: string | null; headRef: string | null; head: string };
  turn?: { id: number; commit: string | null; summary: string };
  merge?: { ref: string; from: string; commit: string; tasks: string[] };
};
type Changes = { work: string[]; notes: string[]; leftOut: LeftOut[] };
type Person = { name: string; email: string };
/** What the hub compares with when a turn ends. */
type Before = { settings: GitSettings; notes: Partial<Record<NoteFile, string>>; tools?: ToolFiles };
type HeldFile = ToolFileChange & { text: string; isWhole: boolean };
type HookRow = Omit<HookChange, 'files' | 'problem'> & { turn: number; files: string };

/** Shared by every instance, because the folder is. Keyed by its path. */
const locks = new Map<string, Promise<unknown>>();
/** The commit each private index is known to match. */
const indexAt = new Map<string, string>();
/** Turns being ended now, by row id and index path. */
const closing = new Set<string>();

const ROW = `room_id AS roomId, status, root, root_key AS rootKey, prefix, git_dir AS gitDir, common_dir AS commonDir,
  branch, start_branch AS startBranch, last_commit AS lastCommit, pending, index_stale AS indexStale, paused_for AS pausedFor`;
const HOOK = `id, room_id AS roomId, agent_id AS agentId, task_id AS taskId, turn, files, status, note, commit_sha AS "commit",
  created_at AS createdAt, decided_at AS decidedAt`;
const TURN = `id, room_id AS roomId, agent_id AS agentId, task_id AS taskId, status, turn, passed_over AS passes,
  base_commit AS base, asked_at AS since, started_at AS startedAt`;

export function createFolder(ctx: Ctx, options: FolderOptions = {}): Folder {
  const { db, events, now } = ctx;
  const { env = process.env, stopAgent = async () => {} } = options;
  const order = options.order ?? ((queue) => (queue[0] ? { agentId: queue[0].agentId, passed: [] } : null));
  const rooms = createRooms(ctx);
  const tasks = createTasks(ctx);
  const notes = createNotes(ctx);
  const messages = createMessages(ctx);
  // Outside the project, where an agent limited to the project folder can't change it.
  const stateDir = (roomId: string) => join(dirname(db.sql.location() ?? ''), 'folders', roomId);

  const selectRow = db.sql.prepare(`SELECT ${ROW} FROM folders WHERE room_id = ?`);
  const selectOpen = db.sql.prepare(`SELECT ${ROW} FROM folders WHERE status <> 'closed'`);
  const selectActive = db.sql.prepare(`SELECT ${ROW} FROM folders WHERE root_key = ? AND status <> 'closed'`);
  const saveRow = db.sql.prepare(`
    INSERT INTO folders (room_id, status, root, root_key, prefix, git_dir, common_dir, branch, start_branch, last_commit)
    VALUES (?, 'opening', ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET status = 'opening', root = excluded.root, root_key = excluded.root_key, prefix = excluded.prefix,
      git_dir = excluded.git_dir, common_dir = excluded.common_dir, branch = excluded.branch,
      start_branch = excluded.start_branch, last_commit = excluded.last_commit, pending = NULL, index_stale = 0, paused_for = NULL
  `);
  const setStatus = db.sql.prepare('UPDATE folders SET status = ? WHERE room_id = ?');
  const setPending = db.sql.prepare('UPDATE folders SET pending = ? WHERE room_id = ?');
  const setLast = db.sql.prepare('UPDATE folders SET last_commit = ?, pending = NULL WHERE room_id = ?');
  const setStale = db.sql.prepare('UPDATE folders SET index_stale = ? WHERE room_id = ?');
  const setPausedFor = db.sql.prepare('UPDATE folders SET paused_for = ? WHERE room_id = ?');

  const selectTurn = db.sql.prepare(`SELECT ${TURN} FROM folder_turns WHERE turn = ?`);
  const selectTurnRow = db.sql.prepare(`SELECT ${TURN} FROM folder_turns WHERE id = ?`);
  const selectHolder = db.sql.prepare(`SELECT ${TURN} FROM folder_turns WHERE room_id = ? AND status IN ('active', 'closing')`);
  const selectWaiting = db.sql.prepare(`SELECT ${TURN} FROM folder_turns WHERE room_id = ? AND status = 'waiting' ORDER BY id`);
  const insertWaiting = db.sql.prepare(
    "INSERT INTO folder_turns (room_id, agent_id, task_id, status, asked_at) VALUES (?, ?, ?, 'waiting', ?)",
  );
  const setTurnStatus = db.sql.prepare('UPDATE folder_turns SET status = ? WHERE id = ? AND status = ?');
  const startTurn = db.sql.prepare(`
    UPDATE folder_turns SET status = 'active', started_at = ?, base_commit = ?,
      turn = (SELECT coalesce(max(turn), 0) + 1 FROM folder_turns)
    WHERE id = ? AND status = 'waiting'
  `);
  const endTurn = db.sql.prepare(
    "UPDATE folder_turns SET status = 'ended', commit_sha = ?, summary = ?, ended_at = ? WHERE id = ? AND status IN ('active', 'closing')",
  );
  const addPass = db.sql.prepare('UPDATE folder_turns SET passed_over = passed_over + 1 WHERE id = ?');
  const selectCommits = db.sql.prepare(`
    SELECT commit_sha AS "commit", base_commit AS base, turn, agent_id AS agentId, summary, ended_at AS at, room_id AS roomId
    FROM folder_turns WHERE task_id = ? AND commit_sha IS NOT NULL ORDER BY turn
  `);
  const setMerged = db.sql.prepare('UPDATE tasks SET merged_at = ?, updated_at = ? WHERE id = ? AND merged_at IS NULL');
  const selectTokens = db.sql.prepare('SELECT token_hash AS hash FROM agents WHERE token_hash IS NOT NULL');

  const selectHook = db.sql.prepare(`SELECT ${HOOK} FROM hook_changes WHERE id = ?`);
  const selectHooks = db.sql.prepare(`SELECT ${HOOK} FROM hook_changes WHERE room_id = ? AND status IN ('pending', 'keeping') ORDER BY rowid`);
  const insertHook = db.sql.prepare('INSERT INTO hook_changes (id, room_id, agent_id, task_id, turn, files, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const setHookFiles = db.sql.prepare("UPDATE hook_changes SET files = ? WHERE id = ? AND status = 'pending'");
  const setHook = db.sql.prepare('UPDATE hook_changes SET status = ?, note = ?, commit_sha = ?, decided_at = ? WHERE id = ? AND status = ?');

  // --- Records ---

  function find(roomId: string): Row | undefined {
    const row = selectRow.get(roomId);
    return row && toRow(row);
  }

  function getOpen(roomId: string): Row {
    const row = find(roomId) ?? (rooms.get(roomId), undefined);
    if (row?.status !== 'open') throw new HubError('conflict', "This room's project folder isn't open. The user opens it by starting the room.");
    return row;
  }

  const holderRow = (roomId: string) => selectHolder.get(roomId) as TurnRow | undefined;
  const waitingRows = (roomId: string) => selectWaiting.all(roomId) as TurnRow[];

  function toWaiting(rows: TurnRow[]): Waiting[] {
    const [first] = rows;
    if (!first) return [];
    const all = tasks.list(first.roomId);
    return rows.map(({ agentId, taskId, since, passes }) => {
      const task = all.find((other) => other.id === taskId);
      return {
        agentId, since, passes,
        changesRequested: task?.changesRequested ?? false,
        unblocks: taskId === null ? 0 : all.filter((other) => !['done', 'cancelled'].includes(other.status) && other.dependsOn.includes(taskId)).length,
      };
    });
  }

  /** Call inside the transaction that makes the change. */
  function announce(roomId: string, turn?: number, result?: { commit: string | null; leftOut: LeftOut[] }): void {
    const row = holderRow(roomId);
    events.append(roomId, 'folder_turn.updated', {
      isOpen: find(roomId)?.status === 'open',
      holder: row ? toTurn(row) : null,
      waiting: waitingRows(roomId).map(({ agentId, taskId, since }) => ({ agentId, taskId, since })),
      ...(result && { ended: { turn, commit: result.commit, leftOut: result.leftOut.slice(0, MAX_LISTED) } }),
    });
  }

  function pause(row: Row, reason: string): void {
    db.tx(() => {
      if (rooms.get(row.roomId).pausedReason !== null) return;
      setPausedFor.run(reason, row.roomId);
      rooms.setPaused(row.roomId, reason);
    });
  }

  function isPausedForFolder(row: Row): boolean {
    const { pausedReason } = rooms.get(row.roomId);
    return pausedReason !== null && pausedReason === find(row.roomId)?.pausedFor;
  }

  function tellOwner(roomId: string, text: string, taskId?: string | null): void {
    messages.send({ roomId, from: 'hub', to: 'user', text, taskId: taskId ?? undefined });
  }

  /** What the turn is for, in words. */
  const titleOf = (taskId: string | null) => (taskId === null ? 'answering a message' : tasks.get(taskId).title);

  /** For work that is saved without the agent handing it on. */
  function unfinishedSummary({ agentId, taskId }: TurnRow): string {
    const { name } = rooms.agent(agentId);
    return taskId === null ? `Changes by ${name} while answering a message` : `Unfinished work by ${name}\n\n${titleOf(taskId)}`;
  }

  /** One operation at a time per folder. */
  async function locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const before = locks.get(key) ?? Promise.resolve();
    const run = before.then(fn, fn);
    const settled = run.catch(() => {});
    locks.set(key, settled);
    try {
      return await run;
    } finally {
      if (locks.get(key) === settled) locks.delete(key);
    }
  }

  // --- The hub's own index ---
  // It holds what the last turn left. An agent can't hide a change by altering the checkout's index.

  const indexPath = (row: Row) => join(stateDir(row.roomId), 'index');
  const ownIndex = (row: Row) => ({ env: { GIT_INDEX_FILE: indexPath(row) } });

  /** Makes the hub's index match a commit, keeping what it knows about unchanged files. */
  async function matchIndex(git: Git, row: Row, commit: string): Promise<void> {
    const path = indexPath(row);
    if (indexAt.get(path) === commit && existsSync(path)) return;
    indexAt.delete(path);
    await mkdir(dirname(path), { recursive: true });
    // Only the hub writes here, one operation at a time, so a lock is left over from a crash.
    await rm(`${path}.lock`, { force: true });
    const { code } = await git.run(['read-tree', '-m', commit], ownIndex(row));
    if (code !== 0) {
      await rm(path, { force: true });
      await git.text(['read-tree', commit], ownIndex(row));
    }
    indexAt.set(path, commit);
  }

  /** What differs from `commit` in the folder, sorted by what the hub does with it. */
  async function readChanges(git: Git, row: Row, commit: string): Promise<Changes> {
    await matchIndex(git, row, commit);
    const entries = (await readStatus(git, ownIndex(row))).filter((entry) => entry.changed);
    const changes: Changes = { work: [], notes: [], leftOut: [] };
    const links = new Map<string, boolean>();
    const hashes = new Set(entries.length > 0 ? selectTokens.all().map(({ hash }) => String(hash)) : []);
    for (const { path, gone } of entries) {
      const inHub = path.toLowerCase().startsWith(`${row.prefix}.hub/`.toLowerCase());
      const name = inHub ? path.slice(row.prefix.length + '.hub/'.length).toLowerCase() : '';
      if (name.startsWith('turn.json')) continue;
      // Deleting a file commits none of its contents.
      const reason = gone ? undefined : await whyLeftOut(row.root, path, links, hashes);
      if (reason) changes.leftOut.push({ path, reason });
      else if (noteFiles.some((file) => name === `${file}.md`)) changes.notes.push(path);
      else changes.work.push(path);
    }
    return changes;
  }

  /** Makes a commit that no branch has yet. Undefined if the files are the same as in `parent`. */
  async function makeCommit(
    git: Git, row: Row, parent: string, paths: string[], author: Person, message: string,
  ): Promise<string | undefined> {
    const own = ownIndex(row);
    if (paths.length === 0) return undefined;
    indexAt.delete(indexPath(row));
    const stdin = paths.map((path) => `${path}\0`).join('');
    await git.text(['update-index', '--add', '--remove', '--replace', '-z', '--stdin'], { ...own, stdin, timeoutMs: STAGING_MS });
    const tree = await git.text(['write-tree'], own);
    if (tree === (await git.text(['rev-parse', '--verify', `${parent}^{tree}`]))) {
      indexAt.set(indexPath(row), parent);
      return undefined;
    }
    const commit = await commitTree(git, tree, [parent], author, message);
    indexAt.set(indexPath(row), commit);
    return commit;
  }

  function commitTree(git: Git, tree: string, parents: string[], author: Person, message: string): Promise<string> {
    const date = gitDate(now());
    return git.text(['commit-tree', tree, ...parents.flatMap((parent) => ['-p', parent])], {
      stdin: `${message.replaceAll('\0', '').trim()}\n`,
      env: {
        GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_NAME: HUB.name, GIT_COMMITTER_EMAIL: HUB.email, GIT_COMMITTER_DATE: date,
      },
    });
  }

  /** Gives the checkout's index the hub's, so the owner's `git status` is clean. Tried again later if it is locked. */
  async function shareIndex(git: Git, row: Row, commit: string): Promise<void> {
    if (indexAt.get(indexPath(row)) !== commit) await matchIndex(git, row, commit);
    // Fills in sizes and times, so git needn't read every file again.
    await git.run(['update-index', '-q', '--refresh'], ownIndex(row));
    const done = await replaceIndex(row, indexPath(row));
    setStale.run(done ? 0 : 1, row.roomId);
  }

  // --- Where the checkout is ---

  type Place = { headRef: string | null; head: string | undefined; tip: string | undefined };

  async function readPlace(git: Git, row: Row): Promise<Place> {
    const [ref, head, tip] = await Promise.all([
      git.run(['symbolic-ref', '--quiet', 'HEAD']), git.commit('HEAD'), git.commit(`refs/heads/${row.branch}`),
    ]);
    return { headRef: ref.code === 0 ? ref.stdout.toString('utf8').trim() : null, head, tip };
  }

  const branchName = (ref: string | null) => (ref ? `the branch "${ref.replace('refs/heads/', '')}"` : 'no branch');

  /** What is different from how the last turn left the folder, for the owner to read. */
  async function whatChanged(git: Git, row: Row, except: string[] = []): Promise<string | null> {
    const operation = unfinishedOperation(row);
    if (operation) return `A ${operation} is in progress in the project folder. Finish or abort it, then resume.`;
    const { headRef, tip } = await readPlace(git, row);
    if (headRef !== `refs/heads/${row.branch}`) {
      return `The project folder is on ${branchName(headRef)}. Switch back to "${row.branch}", then resume.`;
    }
    if (tip !== row.lastCommit) return `The branch "${row.branch}" was changed outside a turn. Keep the change, or undo it yourself and resume.`;
    const work = (await readChanges(git, row, row.lastCommit)).work.filter((path) => !except.includes(path));
    if (work.length > 0) return `Files changed outside a turn: ${listPaths(work)}. Keep the changes, or undo them yourself and resume.`;
    if (row.indexStale) {
      await shareIndex(git, row, row.lastCommit);
      return null;
    }
    // Something can be staged that is no longer in the file itself.
    const output = await git.text(['diff-index', '--cached', '--name-only', '-z', '--no-ext-diff', row.lastCommit]);
    const isNote = (path: string) => path.toLowerCase().startsWith(`${row.prefix}.hub/`.toLowerCase());
    const staged = output.split('\0').filter((path) => path && !isNote(path) && !whyNeverCommitted(path));
    if (staged.length > 0) return `Changes are staged in git: ${listPaths(staged)}. Keep them, or unstage them yourself and resume.`;
    return null;
  }

  // --- Saving ---

  /**
   * Moves the branches to the commits written down in `pending`, then records them. Every step can be
   * repeated. Returns false if only the merge couldn't be done.
   */
  async function settle(git: Git, roomId: string, leftOut: LeftOut[] = []): Promise<boolean> {
    const row = find(roomId)!;
    const { save, turn, merge } = row.pending!;
    const ref = `refs/heads/${row.branch}`;
    const { tip } = await readPlace(git, row);
    if (tip !== save.target) {
      if ((tip ?? null) === save.from) await moveRef(git, ref, save.target, save.from);
      else if (!tip || !(await git.isAncestor(save.target, tip))) {
        throw new HubError('conflict', `The branch "${row.branch}" changed while the hub was saving commit ${save.target.slice(0, 10)} to it.`);
      }
    }
    const place = await readPlace(git, row);
    if (place.headRef !== ref && place.headRef === save.headRef && (place.headRef ? true : place.head === save.head)) {
      await git.text(['symbolic-ref', '-m', 'Agent Hub: back to the room', 'HEAD', ref]);
      place.headRef = ref;
    }
    if (place.headRef === ref && place.tip === save.target) await shareIndex(git, row, save.target);

    let merged = false;
    if (merge) {
      const current = await git.commit(merge.ref);
      merged = current !== undefined && current !== merge.from && (await git.isAncestor(merge.commit, current));
      if (current === merge.from) merged = await moveRef(git, merge.ref, merge.commit, merge.from).then(() => true, () => false);
    }
    db.tx(() => {
      setLast.run(save.target, roomId);
      if (turn) endTurn.run(turn.commit, turn.summary, now(), turn.id);
      if (turn) announce(roomId, (selectTurnRow.get(turn.id) as TurnRow).turn!, { commit: turn.commit, leftOut });
      if (!merged) return;
      for (const id of merge!.tasks) {
        if (setMerged.run(now(), now(), id).changes > 0) events.append(roomId, 'task.updated', { task: tasks.get(id) });
      }
    });
    return !merge || merged;
  }

  async function moveRef(git: Git, ref: string, to: string, from: string | null): Promise<void> {
    if (to === from) return;
    const { code } = await git.run(['update-ref', '-m', 'Agent Hub', '--no-deref', ref, to, from ?? '']);
    // Git may have done it even though it reported a problem.
    if (code !== 0 && (await git.commit(ref)) !== to) {
      throw new HubError('conflict', `Git could not update "${ref.replace('refs/heads/', '')}". Another git program may be using the folder. Try again.`);
    }
  }

  /** Finishes a save that was interrupted. Everything else in this module needs that first. */
  async function finishPending(row: Row): Promise<void> {
    if (!row.pending) return;
    const { save, turn } = row.pending;
    const git = await openGit(row, env);
    if (!(await git.commit(save.target))) {
      // A power cut lost the commit before it reached the disk. The files are still in the folder.
      setPending.run(null, row.roomId);
      if (turn) await saveTurn(find(row.roomId)!, selectTurnRow.get(turn.id) as TurnRow, turn.summary);
      return;
    }
    await settle(git, row.roomId);
  }

  /** Commits everything in the folder as the agent's and ends its turn. Throws, with the turn still going, if it can't. */
  async function saveTurn(row: Row, turn: TurnRow, summary: string): Promise<Saved> {
    const agent = rooms.agent(turn.agentId);
    const base = turn.base!;
    // First, because the settings decide what git does and shows below.
    const notices = await checkGitSettings(row, turn, agent);
    const git = await openGit(row, env);
    if (!(await git.commit(base))) throw new HubError('conflict', `The project's git history no longer contains commit ${base.slice(0, 10)}, where this turn started.`);
    const operation = unfinishedOperation(row);
    if (operation) throw new HubError('conflict', `A ${operation} is in progress in the project folder. Finish or abort it first.`);

    const { headRef, head, tip } = await readPlace(git, row);
    const switched = headRef !== `refs/heads/${row.branch}`;
    // A branch made during the turn holds the turn's work. On any other branch, the files are something else.
    const holdsWork = head !== undefined && (await git.isAncestor(base, head)) && (!tip || (await git.isAncestor(tip, head)));
    if (!head || (switched && !holdsWork)) {
      throw new HubError('conflict', `The project folder is on ${branchName(headRef)}, not on "${row.branch}". Switch back with: git switch ${row.branch}`);
    }
    if (switched) notices.push(`${agent.name} moved the folder to ${branchName(headRef)}. The hub moved it back to "${row.branch}" with the same files.`);
    if (head !== base) {
      notices.push(`${agent.name} changed the branch itself. The hub replaced that with one commit holding the same files. Its last commit was ${head}.`);
    }

    const held = await holdHookChanges(git, row, turn, agent);
    if (held.length > 0) {
      notices.push(`The hub took your changes to these files out of the folder, because they can start programs or hide files: ${listPaths(held)}. The user decides whether to keep them. Don't make them again.`);
    }
    const { work, notes: noteChanges, leftOut } = await readChanges(git, row, base);
    const edited = await findNoteEdits(row);
    const others = work.filter((path) => path.toLowerCase().startsWith(`${row.prefix}.hub/`.toLowerCase()));
    if (edited.length + others.length > 0) {
      const names = listPaths([...edited.map((file) => `.hub/${file}.md`), ...others]);
      const notice = `During ${agent.name}'s turn, these were changed without the hub: ${names}. The agent may have done it, or you. Nothing was undone; the turn's commit shows the change.`;
      notices.push(notice);
      tellOwner(row.roomId, notice, turn.taskId);
    }

    const message = `${subjectOf(summary)}\n\n${taskLine(turn)}Hub-Turn: ${turn.turn}`;
    const author = { name: agent.name, email: `${agent.name.toLowerCase()}@agent-hub.invalid` };
    // Notes alone wait for the next commit: the agent, such as a tester, changed nothing itself.
    const commit = work.length === 0 ? undefined : await makeCommit(git, row, base, [...work, ...noteChanges], author, message);
    const pending: Pending = {
      save: { target: commit ?? base, from: tip ?? null, headRef, head },
      turn: { id: turn.id, commit: commit ?? null, summary },
    };
    setPending.run(JSON.stringify(pending), row.roomId);
    try {
      await settle(git, row.roomId, leftOut);
    } catch (error) {
      // The branch hasn't moved, so the turn can simply be ended again.
      if (error instanceof HubError) setPending.run(null, row.roomId);
      throw error;
    }
    await rm(join(stateDir(row.roomId), 'before.json'), { force: true });
    return { ...(commit && { commit }), leftOut, notices, ...(held.length > 0 && { held }) };
  }

  // --- Hooks and other files that can start programs ---

  const copiesDir = (row: Row) => join(stateDir(row.roomId), 'tool-files');

  function toHookChange({ turn: _turn, files, ...row }: HookRow): HookChange {
    const held = JSON.parse(files) as HeldFile[];
    const hidden = held.filter(({ isWhole }) => !isWhole).map(({ path }) => path);
    return {
      ...row,
      files: held.map(({ path, before, after, text }) => ({ path, text, kind: !before ? 'added' : after ? 'changed' : 'deleted' })),
      problem: hidden.length > 0 ? `The hub can't show all of this change: ${listPaths(hidden)}. To use it, make it yourself.` : null,
    };
  }

  /** Call inside the transaction that makes the change. */
  function announceHook(id: string): void {
    const change = toHookChange(selectHook.get(id) as HookRow);
    events.append(change.roomId, 'hook_change.updated', { change });
  }

  /** Takes changes the agent made to hooks and the like out of the folder, and asks the owner. Returns their paths. */
  async function holdHookChanges(git: Git, row: Row, turn: TurnRow, agent: Agent): Promise<string[]> {
    const before = (await readBefore(row))?.tools;
    if (!before) return [];
    await matchIndex(git, row, turn.base!);
    const copies = copiesDir(row);
    const changes = compareToolFiles(before, await readToolFiles(git, row.root, ownIndex(row), copies, Object.keys(before)));
    if (changes.length > 0) {
      await saveHeld(git, row, turn, agent, changes);
      await putToolFiles(row.root, changes.map(({ path, before: old, after }) => ({ path, before: after, after: old })), copies);
    }
    // Also those the agent proposed without writing them.
    const held = (selectHooks.all(row.roomId) as HookRow[]).filter((entry) => entry.turn === turn.turn);
    return [...new Set(held.flatMap(({ files }) => (JSON.parse(files) as HeldFile[]).map(({ path }) => path)))].sort();
  }

  /** Records changes for the owner to decide, in one request for each turn. */
  async function saveHeld(git: Pick<Git, 'run'>, row: Row, turn: TurnRow, agent: Agent, changes: ToolFileChange[]): Promise<void> {
    const files: HeldFile[] = [];
    for (const change of changes) {
      const { text, isWhole } = await describeChange(git, change, copiesDir(row));
      // Git's settings can hold a password in an address.
      files.push({ ...change, text: isGitFile(change.path) ? hideCredentials(text) : text, isWhole });
    }
    // Saved first, so a crash can't lose the change. The same turn can be ended twice if saving it failed.
    db.tx(() => {
      const known = (selectHooks.all(row.roomId) as HookRow[]).find((entry) => entry.turn === turn.turn && entry.status === 'pending');
      if (known) {
        const others = (JSON.parse(known.files) as HeldFile[]).filter(({ path }) => !changes.some((change) => change.path === path));
        setHookFiles.run(JSON.stringify([...others, ...files]), known.id);
        return announceHook(known.id);
      }
      const id = ctx.newId();
      insertHook.run(id, row.roomId, turn.agentId, turn.taskId, turn.turn, JSON.stringify(files), now());
      announceHook(id);
      const names = listPaths(changes.map(({ path }) => path));
      tellOwner(row.roomId, `${agent.name} changed files that need your approval: ${names}. They are out of the project folder until you keep or discard the change.`, turn.taskId);
    });
  }

  /** Puts what the owner chose to keep into the folder, which must be free. Every step can be repeated after a crash. */
  async function applyKept(roomId: string): Promise<void> {
    for (const change of selectHooks.all(roomId) as HookRow[]) {
      if (change.status !== 'keeping') continue;
      const row = getOpen(roomId);
      const git = await openGit(row, env);
      const files = JSON.parse(change.files) as HeldFile[];
      const paths = files.map(({ path }) => path);
      const finish = (status: 'kept' | 'failed', note: string | null, commit: string | null) => db.tx(() => {
        setHook.run(status, note, commit, now(), change.id, 'keeping');
        announceHook(change.id);
        if (note) tellOwner(roomId, note, change.taskId);
      });
      await matchIndex(git, row, row.lastCommit);
      const current = await readToolFiles(git, row.root, ownIndex(row), copiesDir(row), paths);
      const moved = files.filter(({ path, before, after }) => !isSame(current[path], before) && !isSame(current[path], after)).map(({ path }) => path);
      if (moved.length > 0) {
        finish('failed', `The hook change you kept was not put in place, because these files changed in the meantime: ${listPaths(moved)}. Ask for the change again.`, null);
        continue;
      }
      const reason = await whatChanged(git, row, paths);
      if (reason) return pause(row, reason);
      try {
        await putToolFiles(row.root, files.map(({ path, after }) => ({ path, before: current[path] ?? null, after })), copiesDir(row));
      } catch (error) {
        // One that can't be written must not keep the folder from everyone.
        await putToolFiles(row.root, files.map(({ path, before, after }) => ({ path, before: after, after: before })), copiesDir(row)).catch(() => {});
        finish('failed', `The hook change you kept was not put in place. ${messageOf(error)}`, null);
        continue;
      }
      const { name } = rooms.agent(change.agentId);
      const work = (await readChanges(git, row, row.lastCommit)).work.filter((path) => paths.includes(path));
      const author = { name, email: `${name.toLowerCase()}@agent-hub.invalid` };
      const message = `${subjectOf(`Change ${listPaths(paths)}`)}\n\nKept by the owner.\n\n${taskLine(change)}Hub-Turn: ${change.turn}`;
      const commit = await makeCommit(git, row, row.lastCommit, work, author, message);
      if (commit) {
        const save = { target: commit, from: row.lastCommit, headRef: `refs/heads/${row.branch}`, head: row.lastCommit };
        setPending.run(JSON.stringify({ save } satisfies Pending), roomId);
        await settle(git, roomId);
      }
      finish('kept', null, commit ?? null);
    }
  }

  const beforePath = (row: Row) => join(stateDir(row.roomId), 'before.json');
  const notePath = (row: Row, file: NoteFile) => join(row.root, row.prefix, '.hub', `${file}.md`);

  async function readBefore(row: Row): Promise<Before | null> {
    try {
      return JSON.parse(await readFile(beforePath(row), 'utf8')) as Before;
    } catch {
      return null;
    }
  }

  async function rememberBefore(row: Row): Promise<void> {
    const git = await openGit(row, env);
    await matchIndex(git, row, row.lastCommit);
    const before: Before = { settings: await readGitSettings(row), notes: {}, tools: await readToolFiles(git, row.root, ownIndex(row), copiesDir(row)) };
    for (const file of noteFiles) {
      const text = await readFile(notePath(row, file), 'utf8').catch(() => null);
      if (text !== null) before.notes[file] = text;
    }
    await mkdir(stateDir(row.roomId), { recursive: true });
    await replaceFile(beforePath(row), JSON.stringify(before));
  }

  /**
   * Changes to git's settings that do no harm stay, and everyone in the room is told. Hooks and other settings
   * that can start programs or hide files wait for the owner, like the hooks of other tools.
   */
  async function checkGitSettings(row: Row, turn: TurnRow, agent: Agent): Promise<string[]> {
    const before = await readBefore(row);
    if (!before) return [];
    const settings = await readGitSettings(row);
    const found = await sortGitChanges(before.settings, settings, env, stateDir(row.roomId));
    // In a linked worktree these files are outside the project folder, so the hub couldn't put a kept one in place.
    if (!hasOwnGitFolder(row)) found.undone.push(...found.held.splice(0));
    const kept = join(stateDir(row.roomId), 'kept', `turn-${turn.turn}`);
    const notices: string[] = [];
    if (found.held.length > 0) {
      const copy = async (contents: string | undefined) => (contents === undefined ? null : keepCopy(copiesDir(row), Buffer.from(contents, 'base64')));
      const changes: ToolFileChange[] = [];
      for (const name of found.held) changes.push({ path: `.git/${name}`, before: await copy(before.settings[name]), after: await copy(settings[name]) });
      await saveHeld({ run: gitOutside(stateDir(row.roomId), env) }, row, turn, agent, changes);
    }
    await restoreGitSettings(row, before.settings, [...found.held, ...found.undone], kept);
    if (found.undone.length > 0) {
      const names = listPaths(found.undone.map((name) => name.replace(/^link:/, '')));
      const notice = `During ${agent.name}'s turn, these files in the project's .git folder changed: ${names}. The hub put the old ones back, because it can't show you what they would do. The changed ones are in ${kept}.`;
      tellOwner(row.roomId, notice, turn.taskId);
      notices.push(notice);
    }
    if (found.open.length > 0) {
      // Saved first, so that a turn that is ended twice tells it only once.
      await replaceFile(beforePath(row), JSON.stringify({ ...before, settings: await readGitSettings(row) } satisfies Before));
      messages.send({ roomId: row.roomId, from: 'hub', to: 'all', text: `${agent.name} changed this project's git settings: ${found.open.join('; ')}.`, taskId: turn.taskId ?? undefined });
    }
    return notices;
  }

  const hasOwnGitFolder = ({ root, gitDir, commonDir }: Row) => gitDir === commonDir && relative(join(root, '.git'), gitDir) === '';

  /** Notes files that hold something other than what was there before plus the hub's own entries. */
  async function findNoteEdits(row: Row): Promise<NoteFile[]> {
    const before = await readBefore(row);
    if (!before) return [];
    const edited: NoteFile[] = [];
    const plain = (text: string) => text.replaceAll('\r\n', '\n').trimEnd();
    for (const file of noteFiles) {
      const old = plain(before.notes[file] ?? '');
      const text = plain(await readFile(notePath(row, file), 'utf8').catch(() => ''));
      if (text === old) continue;
      let added = text.startsWith(old) ? text.slice(old.length) : null;
      if (added !== null && old === '') added = added.replace(/^# [^\n]+\n\n[^\n]+\n/, '');
      if (added !== null) {
        for (const note of notes.list(row.roomId, file)) added = added.replace(entryInFile(note), '');
      }
      if (added === null || added.trim() !== '') edited.push(file);
    }
    return edited;
  }

  // --- Passing the turn on ---

  /** Ends a turn whose agent is out of time or gave it up. If the work can't be saved, the room pauses with the turn still held. */
  async function closeTurn(row: Row, id: number, stop: boolean): Promise<void> {
    const key = `${indexPath(row)}:${id}`;
    if (closing.has(key)) return;
    closing.add(key);
    try {
      const turn = selectTurnRow.get(id) as TurnRow;
      const agent = rooms.agent(turn.agentId);
      const started = db.tx(() => {
        const changed = setTurnStatus.run('closing', id, 'active').changes > 0;
        if (changed) announce(row.roomId);
        return changed || turn.status === 'closing';
      });
      if (!started) return;
      if (stop) {
        try {
          await stopAgent(turn.agentId, turn.turn!);
        } catch (error) {
          pause(row, `${agent.name} could not be stopped, so its unfinished work isn't saved yet. ${messageOf(error)}`);
          return;
        }
      }
      await locked(row.rootKey, async () => {
        try {
          const current = getOpen(row.roomId);
          await finishPending(current);
          if ((selectTurnRow.get(id) as TurnRow).status === 'closing') {
            await saveTurn(find(row.roomId)!, turn, unfinishedSummary(turn));
          }
        } catch (error) {
          if (!(error instanceof HubError)) console.error("Saving an agent's unfinished work failed:", error);
          pause(row, `${agent.name}'s unfinished work could not be saved. ${messageOf(error)}`);
        }
        await passOn(row.roomId, { fresh: true });
      });
    } finally {
      closing.delete(key);
    }
  }

  /**
   * Starts the next turn if the folder is free and as the last turn left it, then updates the turn file.
   * `fresh` means the hub has just saved everything. Call it inside the lock.
   */
  async function passOn(roomId: string, { asking, fresh = false }: { asking?: string; fresh?: boolean } = {}): Promise<void> {
    try {
      await startNext(roomId, asking, fresh);
    } catch (error) {
      if (!(error instanceof HubError)) console.error('Starting the next turn failed:', error);
      const row = find(roomId);
      if (row) pause(row, `The next turn can't start. ${messageOf(error)}`);
    }
    await writeTurnFile(roomId);
  }

  async function startNext(roomId: string, asking: string | undefined, fresh: boolean): Promise<void> {
    if (holderRow(roomId)) return;
    await applyKept(roomId);
    const row = getOpen(roomId);
    if (holderRow(roomId) || rooms.get(roomId).pausedReason !== null) return;
    db.tx(() => {
      const gone = waitingRows(roomId).filter((entry) => !stillWants(entry));
      for (const entry of gone) setTurnStatus.run('left', entry.id, 'waiting');
      if (gone.length > 0) announce(roomId);
    });
    if (waitingRows(roomId).length === 0) return;
    if (!fresh) {
      const reason = await whatChanged(await openGit(row, env), row);
      if (reason) return pause(row, reason);
    }
    await rememberBefore(row);
    db.tx(() => {
      // Read again: the queue and the room may have changed while git was running.
      if (holderRow(roomId) || rooms.get(roomId).pausedReason !== null) return;
      const queue = waitingRows(roomId);
      const choice = order(toWaiting(queue));
      const next = queue.find((entry) => entry.agentId === choice?.agentId);
      if (!next) return;
      for (const entry of queue) if (choice!.passed.includes(entry.agentId)) addPass.run(entry.id);
      startTurn.run(now(), row.lastCommit, next.id);
      announce(roomId);
      // An agent that only answers is started by the hub, with the message itself.
      if (next.agentId === asking || next.taskId === null) return;
      const { turn } = selectTurnRow.get(next.id) as TurnRow;
      const text = `The project folder is yours: turn ${turn}, for "${tasks.get(next.taskId).title}". You can change files now.`;
      messages.send({ roomId, from: 'hub', to: next.agentId, text, taskId: next.taskId });
    });
  }

  function stillWants({ agentId, taskId }: TurnRow): boolean {
    if (taskId === null) return true;
    const task = tasks.get(taskId);
    const heldByOther = task.holderId !== null && task.holderId !== agentId && task.leaseExpiresAt! > now();
    return !heldByOther && !['done', 'blocked', 'cancelled'].includes(task.status);
  }

  /** A copy for agents to read. The database decides who has the turn. */
  async function writeTurnFile(roomId: string): Promise<void> {
    const row = find(roomId);
    if (!row) return;
    const folder = join(row.root, row.prefix, '.hub');
    const path = join(folder, 'turn.json');
    try {
      if (row.status !== 'open') return await rm(path, { force: true });
      await mkdir(folder, { recursive: true });
      // An agent could put a link here to make the hub write somewhere else.
      if (!lstatSync(folder).isDirectory()) return;
      const describeEntry = ({ agentId, taskId }: TurnRow) => ({
        agent: rooms.agent(agentId).name, task: taskId, title: titleOf(taskId),
      });
      const holder = holderRow(roomId);
      const contents = {
        note: "A copy of the hub's record. Changing it gives nobody the turn.",
        branch: row.branch,
        turn: holder?.turn ?? null,
        holder: holder ? { ...describeEntry(holder), since: new Date(holder.startedAt!).toISOString() } : null,
        waiting: waitingRows(roomId).map((entry) => ({ ...describeEntry(entry), since: new Date(entry.since).toISOString() })),
      };
      await replaceFile(path, `${JSON.stringify(contents, null, 2)}\n`);
    } catch (error) {
      console.error(`Writing ${path} failed:`, error);
    }
  }

  // --- Opening ---

  /** Refuses with what the owner has to do first. Changes nothing in the project. */
  async function checkReady(git: Git, row: Row): Promise<string> {
    const operation = unfinishedOperation(row);
    if (operation) throw new HubError('conflict', `A ${operation} is in progress in this project. Finish or abort it, then start the room.`);
    const head = await git.commit('HEAD');
    if (!head) throw new HubError('conflict', 'This project has no commits yet. Commit your files once, then start the room.');
    if (row.prefix && !(await git.run(['rev-parse', '--verify', '--quiet', `HEAD:${row.prefix.slice(0, -1)}`])).stdout.length) {
      throw new HubError('conflict', `This folder isn't a repository of its own, and "${row.root}", which contains it, has no commits of its files. Run "git init" in the project folder and commit your files, or commit them in "${row.root}".`);
    }
    if (git.setting('core.sparsecheckout') === 'true') {
      throw new HubError('conflict', 'This project uses a sparse checkout, which the hub can\'t work with. Run "git sparse-checkout disable" first.');
    }
    for (const filter of git.projectFilters) {
      const used = /^[\w.-]+$/.test(filter) ? await git.text(['ls-files', '-z', '--', `:(top,attr:filter=${filter})`]) : filter;
      if (used) {
        throw new HubError('conflict', `This project's own git settings start a program for some files (filter "${filter}"). The hub never runs those. If you trust it, move the filter to your personal settings with "git config --global".`);
      }
    }

    // A copy, with nothing hidden, so that the check sees what the first turn's commit would contain.
    const path = indexPath(row);
    indexAt.delete(path);
    await mkdir(dirname(path), { recursive: true });
    await rm(`${path}.lock`, { force: true });
    if (existsSync(join(row.gitDir, 'index'))) await copyFile(join(row.gitDir, 'index'), path);
    else await git.text(['read-tree', head], ownIndex(row));
    // A lower-case letter or "S" marks a file git was told to ignore changes to.
    const flagged = (await git.text(['ls-files', '-v', '-z'], ownIndex(row)))
      .split('\0').filter((line) => /^[a-zS] /.test(line)).map((line) => line.slice(2));
    for (const flag of flagged.length > 0 ? ['--no-assume-unchanged', '--no-skip-worktree'] : []) {
      await git.text(['update-index', flag, '-z', '--stdin'], { ...ownIndex(row), stdin: flagged.map((name) => `${name}\0`).join('') });
    }
    const staged = (await readStatus(git, ownIndex(row))).filter((entry) => entry.staged).map((entry) => entry.path);
    indexAt.set(path, head);
    const { work } = staged.length > 0 ? { work: [] } : await readChanges(git, row, head);
    const dirty = [...new Set([...staged, ...work])];
    if (dirty.length > 0) {
      const hidden = dirty.some((name) => flagged.includes(name)) ? ' Git was told to hide changes to some of them (assume-unchanged or skip-worktree).' : '';
      throw new HubError('conflict', `Uncommitted changes: ${listPaths(dirty)}. Commit or undo them, then start the room. The hub changed nothing.${hidden}`);
    }
    return head;
  }

  /** A name no other branch has, also when only the letter case differs, which Windows ignores. */
  async function chooseBranch(git: Git, room: { id: string; name: string }): Promise<string> {
    const refs = (await git.text(['for-each-ref', '--format=%(refname)', 'refs/heads/'])).toLowerCase().split('\n');
    if (refs.includes('refs/heads/hub')) {
      throw new HubError('conflict', 'This project has a branch called "hub", so git can\'t create "hub/..." branches. Rename it first: git branch -m hub <new name>');
    }
    const name = `hub/${toBranchPart(room.name) || `room-${room.id.slice(0, 8)}`}`;
    const isTaken = (branch: string) => {
      const ref = `refs/heads/${branch}`.toLowerCase();
      return refs.some((other) => other === ref || other.startsWith(`${ref}/`));
    };
    let branch = name;
    for (let i = 2; isTaken(branch); i++) branch = `${name}-${i}`;
    return branch;
  }

  /** Keeps existing entries, and adds the turn file if it isn't there. */
  async function excludeTurnFile(row: Row): Promise<void> {
    const path = join(row.commonDir, 'info', 'exclude');
    const line = excludeLine(row, 'turn.json*');
    const text = await readFile(path, 'utf8').catch(() => '');
    if (text.split(/\r?\n/).includes(line)) return;
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, `${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`);
  }

  /** The branches this room works with, or the project's current one. */
  async function findCommittedNotes(git: Git, repo: Repo, roomId: string): Promise<string[]> {
    const row = find(roomId);
    const found = new Set<string>();
    for (const ref of ['HEAD', ...(row ? [`refs/heads/${row.branch}`, `refs/heads/${row.startBranch}`] : [])]) {
      const { code, stdout } = await git.run(['ls-tree', '--full-tree', '--name-only', '-z', ref, '--', `${repo.prefix}.hub/`]);
      if (code !== 0) continue;
      for (const path of stdout.toString('utf8').split('\0')) {
        if (noteFiles.some((file) => path.toLowerCase() === `${repo.prefix}.hub/${file}.md`.toLowerCase())) found.add(path);
      }
    }
    return [...found];
  }

  async function areNotesIgnored(git: Git, repo: Repo): Promise<boolean> {
    const { code } = await git.run(['check-ignore', '--quiet', '--no-index', '--', `${repo.prefix}.hub/${noteFiles[0]}.md`]);
    if (code > 1) throw new HubError('conflict', 'Git could not tell whether it leaves the notes out.');
    return code === 0;
  }

  async function setNotesStayHere(roomId: string, stay: boolean): Promise<void> {
    const repo = await findRepo(rooms.get(roomId).projectPath, env);
    const rootKey = repo.root.toLowerCase();
    await locked(rootKey, async () => {
      const git = await openGit(repo, env);
      if (stay) {
        const committed = await findCommittedNotes(git, repo, roomId);
        if (committed.length > 0) {
          throw new HubError('conflict', `Git already has notes of this project: ${listPaths(committed)}. This setting can't take them out of earlier commits. Remove them from git yourself first, or use it in a project without committed notes.`);
        }
      }
      if ((await areNotesIgnored(git, repo)) === stay) return;
      const line = excludeLine(repo, '*.md');
      const change = (text: string) => {
        const others = text.split(/(?<=\n)/).filter((entry) => entry.trimEnd() !== line).join('');
        return stay ? `${others}${others && !others.endsWith('\n') ? '\n' : ''}${line}\n` : others;
      };
      const path = join(repo.commonDir, 'info', 'exclude');
      await mkdir(dirname(path), { recursive: true });
      await replaceFile(path, change(await readFile(path, 'utf8').catch(() => '')));
      // So that the change isn't taken for one by the agent whose turn it is.
      const active = selectActive.get(rootKey);
      const row = active && find(String(active.roomId));
      const before = row && (await readBefore(row));
      if (before) {
        const text = change(Buffer.from(before.settings['info/exclude'] ?? '', 'base64').toString('utf8'));
        const settings = { ...before.settings, 'info/exclude': Buffer.from(text).toString('base64') };
        await replaceFile(beforePath(row), JSON.stringify({ ...before, settings } satisfies Before));
      }
      if ((await areNotesIgnored(git, repo)) !== stay) {
        throw new HubError('conflict', `Your own git ignore rules decide about the .hub folder. Change them ${stay ? 'to leave the notes out' : 'to have the notes committed'}.`);
      }
    });
  }

  async function open(roomId: string): Promise<OpenFolder> {
    const room = rooms.get(roomId);
    const repo = await findRepo(room.projectPath, env);
    const rootKey = repo.root.toLowerCase();
    return locked(rootKey, async () => {
      const known = find(roomId);
      if (known?.status === 'open') return toOpenFolder(known);
      const checkFree = () => {
        const other = selectActive.get(rootKey);
        if (other && other.roomId !== roomId) {
          throw new HubError('conflict', `The room "${rooms.get(String(other.roomId)).name}" is already active in this folder. Only one room at a time can use it.`);
        }
      };
      checkFree();
      const git = await openGit(repo, env);
      const draft: Row = {
        ...repo, roomId, rootKey, status: 'opening', branch: known?.branch ?? '', startBranch: '', lastCommit: '',
        pending: null, indexStale: false, pausedFor: null,
      };
      const head = await checkReady(git, draft);
      const { headRef, tip } = await readPlace(git, draft.branch ? draft : { ...draft, branch: 'hub/-' });
      if (!headRef) throw new HubError('conflict', 'This project is on no branch (detached HEAD). Switch to the branch you want the work merged into, then start the room.');
      const branch = known?.branch ?? (await chooseBranch(git, room));
      const back = known !== undefined && headRef === `refs/heads/${branch}`;
      const startBranch = back ? known.startBranch : headRef.replace('refs/heads/', '');
      const start = (known && tip) || head;
      db.tx(() => {
        checkFree();
        saveRow.run(roomId, repo.root, rootKey, repo.prefix, repo.gitDir, repo.commonDir, branch, startBranch, start);
      });
      const row = find(roomId)!;
      try {
        await excludeTurnFile(row);
        const ref = `refs/heads/${branch}`;
        if (!(known && tip)) await moveRef(git, ref, start, null);
        if (headRef !== ref) {
          // At the same commit, no file changes. Otherwise git refuses to overwrite any file, even an ignored one.
          if (start === head) await git.text(['symbolic-ref', '-m', 'Agent Hub: start of the room', 'HEAD', ref]);
          else await git.text(['checkout', '--quiet', '--no-overwrite-ignore', '--no-recurse-submodules', branch, '--']);
        }
        await matchIndex(git, row, start);
      } catch (error) {
        setStatus.run('closed', roomId);
        throw error;
      }
      markOpen(roomId);
      await writeTurnFile(roomId);
      return toOpenFolder(row);
    });
  }

  function markOpen(roomId: string): void {
    db.tx(() => {
      setStatus.run('open', roomId);
      announce(roomId);
    });
  }

  return {
    open,
    async notesStayHere(roomId) {
      const repo = await findRepo(rooms.get(roomId).projectPath, env);
      const git = await openGit(repo, env);
      return (await areNotesIgnored(git, repo)) && (await findCommittedNotes(git, repo, roomId)).length === 0;
    },
    setNotesStayHere,
    isOpen: (roomId) => find(roomId)?.status === 'open',
    async close(roomId) {
      return locked(getOpen(roomId).rootKey, async () => {
        await finishPending(getOpen(roomId));
        const row = getOpen(roomId);
        const holder = holderRow(roomId);
        if (holder) throw new HubError('conflict', `${rooms.agent(holder.agentId).name} has the turn. Stop it before closing the room.`);
        const start = `refs/heads/${row.startBranch}`;
        let branch = row.branch;
        let reason: string | undefined;
        try {
          const git = await openGit(row, env);
          const { headRef } = await readPlace(git, row);
          branch = headRef?.replace('refs/heads/', '') ?? '';
          if (headRef !== start) {
            reason = (await whatChanged(git, row)) ?? undefined;
            if (!reason) {
              await saveNotes(git, row);
              await git.text(['checkout', '--quiet', '--no-overwrite-ignore', '--no-recurse-submodules', row.startBranch, '--']);
              branch = row.startBranch;
            }
          }
        } catch (error) {
          if (!(error instanceof HubError)) throw error;
          reason = error.message;
        }
        db.tx(() => {
          for (const entry of waitingRows(roomId)) setTurnStatus.run('left', entry.id, 'waiting');
          setStatus.run('closed', roomId);
          announce(roomId);
        });
        indexAt.delete(indexPath(row));
        await writeTurnFile(roomId);
        return { branch, ...(reason && { reason: `The folder stays on "${branch}". ${reason}` }) };
      });
    },
    async take(agentId, taskId) {
      const { roomId } = rooms.agent(agentId);
      const row = getOpen(roomId);
      const asked = db.tx(() => {
        if (taskId !== null && tasks.get(taskId).roomId !== roomId) throw new HubError('not_found', `There is no task "${taskId}" in this room.`);
        const holder = holderRow(roomId);
        if (holder?.agentId === agentId && holder.status === 'active') {
          if (holder.taskId === taskId) return holder.id;
          throw new HubError('conflict', `You have turn ${holder.turn} for "${titleOf(holder.taskId)}". Finish it before asking for another.`);
        }
        const waiting = waitingRows(roomId).find((entry) => entry.agentId === agentId);
        if (waiting?.taskId === taskId) return waiting.id;
        if (waiting) setTurnStatus.run('left', waiting.id, 'waiting');
        const id = Number(insertWaiting.run(roomId, agentId, taskId, now()).lastInsertRowid);
        announce(roomId);
        return id;
      });
      await locked(row.rootKey, async () => {
        const current = getOpen(roomId);
        if (current.pending) {
          await finishPending(current).catch((error) => pause(current, messageOf(error)));
        }
        await passOn(roomId, { asking: agentId });
      });
      const { status, turn } = selectTurnRow.get(asked) as TurnRow;
      if (status === 'active') return { turn: turn! };
      return { waitingFor: holderRow(roomId)?.agentId ?? 'user' };
    },
    async end(turn, summary) {
      checkText('Summary', summary, MAX_SUMMARY_KB);
      const row = getOpen(getActive(turn).roomId);
      return locked(row.rootKey, async () => {
        await finishPending(getOpen(row.roomId));
        const saved = await saveTurn(getOpen(row.roomId), getActive(turn), summary);
        await passOn(row.roomId, { fresh: true });
        return saved;
      });
    },
    async proposeHook(turn, path, content) {
      checkText('Content', content, 64);
      const parts = path.replaceAll('\\', '/').split('/');
      // Windows drops dots and spaces at the end of a name, so it would be another file than the owner sees.
      const isGitHook = parts.length === 3 && isGitFile(parts.join('/')) && parts[1] === 'hooks';
      const isPlain = parts.every((part, i) => part && !/[<>:"|?*\x00-\x1f]|[. ]$/.test(part) && (part.toLowerCase() !== '.git' || (isGitHook && i === 0)));
      if (!isPlain) throw new HubError('invalid', 'Give a path from the project folder, such as ".claude/settings.json".');
      const row = getOpen(getActive(turn).roomId);
      const full = (isGitHook ? '' : row.prefix) + parts.join('/');
      if (isGitHook && !hasOwnGitFolder(row)) throw new HubError('invalid', 'This project is a linked worktree, so its git hooks are outside the project folder. Ask the user to add the hook.');
      if (!isGitHook && !isToolFile(full)) throw new HubError('invalid', `"${path}" doesn't start programs in a tool the hub knows, so write it yourself.`);
      await locked(row.rootKey, async () => {
        const holder = getActive(turn);
        const found = await readBefore(row);
        const gitHook = isGitHook ? found?.settings[`hooks/${parts[2]}`] : undefined;
        const before = gitHook !== undefined ? await keepCopy(copiesDir(row), Buffer.from(gitHook, 'base64')) : (found?.tools?.[full] ?? null);
        const after = await keepCopy(copiesDir(row), Buffer.from(content));
        if (isSame(before, after)) throw new HubError('conflict', `"${path}" already has this content.`);
        await saveHeld(await openGit(row, env), row, holder, rooms.agent(holder.agentId), [{ path: full, before, after }]);
      });
    },
    async release(agentId) {
      const { roomId } = rooms.agent(agentId);
      const row = find(roomId);
      if (row?.status !== 'open') return;
      db.tx(() => {
        const waiting = waitingRows(roomId).find((entry) => entry.agentId === agentId);
        if (!waiting) return;
        setTurnStatus.run('left', waiting.id, 'waiting');
        announce(roomId);
      });
      const holder = holderRow(roomId);
      if (holder?.agentId === agentId && holder.status === 'active') await closeTurn(row, holder.id, false);
      else await locked(row.rootKey, () => writeTurnFile(roomId));
    },
    check(agentId, turn) {
      if (getActive(turn).agentId !== agentId) throw stale(turn);
    },
    holder(roomId) {
      const row = holderRow(roomId);
      return row && toTurn(row);
    },
    waiting: (roomId) => toWaiting(waitingRows(roomId)),
    async expire() {
      const due = selectOpen.all().map(toRow).flatMap((row) => {
        const turn = row.status === 'open' ? holderRow(row.roomId) : undefined;
        if (!turn) return [];
        // The owner is sorting out why it couldn't be saved.
        if (turn.status === 'closing') return isPausedForFolder(row) ? [] : [{ row, turn }];
        const task = turn.taskId === null ? null : tasks.get(turn.taskId);
        const isHeld = task ? task.holderId === turn.agentId && task.leaseExpiresAt! > now() : rooms.agent(turn.agentId).status === 'working';
        return isHeld || turn.startedAt! + CLAIM_MS > now() ? [] : [{ row, turn }];
      });
      await Promise.all(due.map(({ row, turn }) => closeTurn(row, turn.id, true)));
    },
    async next(roomId) {
      const row = getOpen(roomId);
      const holder = holderRow(roomId);
      if (holder?.status === 'closing' && !isPausedForFolder(row)) return closeTurn(row, holder.id, true);
      await locked(row.rootKey, async () => {
        await finishPending(getOpen(roomId)).catch((error) => pause(row, messageOf(error)));
        await passOn(roomId);
      });
    },
    async keep(roomId) {
      return locked(getOpen(roomId).rootKey, async () => {
        let row = getOpen(roomId);
        try {
          await finishPending(row);
        } catch (error) {
          if (!(error instanceof HubError)) throw error;
          // The owner chooses what is on the branch now. The commit stays recorded with its turn.
          const { turn, save } = row.pending!;
          db.tx(() => {
            setPending.run(null, roomId);
            if (turn) endTurn.run(turn.commit, turn.summary, now(), turn.id);
            if (turn) announce(roomId);
          });
          tellOwner(roomId, `Commit ${save.target} isn't on the branch "${row.branch}". Add it with "git cherry-pick" if you want it.`);
        }
        const holder = holderRow(roomId);
        if (holder?.status === 'active') throw new HubError('conflict', `${rooms.agent(holder.agentId).name} has the turn now, so there is nothing to keep.`);
        if (holder) await saveTurn(getOpen(roomId), holder, unfinishedSummary(holder));

        row = getOpen(roomId);
        const git = await openGit(row, env);
        const operation = unfinishedOperation(row);
        if (operation) throw new HubError('conflict', `A ${operation} is in progress in the project folder. Finish or abort it first.`);
        const { headRef, head, tip } = await readPlace(git, row);
        if (headRef !== `refs/heads/${row.branch}` || !head || !tip) {
          throw new HubError('conflict', `The project folder is on ${branchName(headRef)}. Switch back to "${row.branch}" first.`);
        }
        const { work, notes: noteChanges, leftOut } = await readChanges(git, row, tip);
        const owner = { name: git.setting('user.name') || 'Owner', email: git.setting('user.email') || 'owner@agent-hub.invalid' };
        const commit = await makeCommit(git, row, tip, [...work, ...noteChanges], owner, 'Keep changes made outside a turn');
        setPending.run(JSON.stringify({ save: { target: commit ?? tip, from: tip, headRef, head } } satisfies Pending), roomId);
        await settle(git, roomId);
        if (isPausedForFolder(row)) rooms.setPaused(roomId, null);
        await passOn(roomId, { fresh: true });
        return { ...(commit && { commit }), leftOut, notices: [] };
      });
    },
    async diff(taskId, maxBytes = MAX_DIFF_BYTES) {
      const task = tasks.get(taskId);
      const found = selectCommits.all(taskId).map((entry) => ({ ...entry })) as (TaskDiff['commits'][number] & { base: string })[];
      const commits = found.map(({ base: _base, ...commit }) => ({
        commit: commit.commit, turn: commit.turn, agentId: commit.agentId, summary: commit.summary, at: commit.at,
      }));
      const row = find(task.roomId);
      if (!row || found.length === 0) return { commits, text: '', cut: false };
      const git = await openGit(row, env);
      let text = '';
      let left = maxBytes;
      // The hub wrote these, so they aren't part of the work.
      const withoutNotes = noteFiles.map((file) => `:(top,exclude,literal)${row.prefix}.hub/${file}.md`);
      for (const { commit, base, turn, agentId } of found) {
        const heading = `${text ? '\n' : ''}commit ${commit}\nturn ${turn}, ${rooms.agent(agentId).name}\n\n`;
        left -= Buffer.byteLength(heading);
        if (left <= 0) return { commits, text, cut: true };
        const args = ['diff-tree', '-r', '-M', '--patch-with-stat', '--no-color', '--no-ext-diff', '--no-textconv', '--submodule=short', base, commit, '--', ':(top)', ...withoutNotes];
        const output = await git.run(args, { cutAfterBytes: left });
        if (output.code !== 0) throw new HubError('conflict', `Git could not show commit ${commit.slice(0, 10)}.`);
        left -= output.stdout.length;
        // Don't end inside a character.
        text += heading + new TextDecoder().decode(output.stdout, { stream: output.cut });
        if (output.cut) return { commits, text, cut: true };
      }
      return { commits, text, cut: false };
    },
    commitOf(taskId) {
      const last = selectCommits.all(taskId).at(-1);
      return last && String(last.commit);
    },
    async merge(roomId, { evenIfUnfinished = false } = {}) {
      return locked(getOpen(roomId).rootKey, async (): Promise<MergeResult> => {
        await finishPending(getOpen(roomId));
        const row = getOpen(roomId);
        const holder = holderRow(roomId);
        if (holder) return { ok: false, reason: `${rooms.agent(holder.agentId).name} is changing files now. Merge when its turn is over, or stop it first.` };
        const git = await openGit(row, env);
        const changed = await whatChanged(git, row);
        if (changed) return { ok: false, reason: changed };
        const all = tasks.list(roomId);
        const unfinished = all.filter((task) => !['done', 'cancelled'].includes(task.status)).map(({ id, title, status }) => ({ id, title, status }));
        if (unfinished.length > 0 && !evenIfUnfinished) {
          return { ok: false, reason: `${unfinished.length} ${unfinished.length === 1 ? 'task is' : 'tasks are'} not finished.`, unfinished };
        }
        const [driver] = git.projectMergeDrivers;
        if (driver) return { ok: false, reason: `This project's own git settings start a program to merge files ("${driver}"). The hub never runs those, so merge "${row.branch}" yourself.` };

        const ref = `refs/heads/${row.startBranch}`;
        const from = await git.commit(ref);
        if (!from) return { ok: false, reason: `The branch "${row.startBranch}" no longer exists.` };
        const worktrees = (await git.text(['worktree', 'list', '--porcelain', '-z'])).split('\0');
        if (worktrees.includes(`branch ${ref}`)) return { ok: false, reason: `"${row.startBranch}" is open in another worktree of this project. Switch that one to another branch first.` };

        const { notes: noteChanges } = await readChanges(git, row, row.lastCommit);
        const target = (await makeCommit(git, row, row.lastCommit, noteChanges, HUB, 'Update shared notes')) ?? row.lastCommit;
        if (await git.isAncestor(target, from)) return { ok: false, reason: `There is nothing new to merge into "${row.startBranch}".` };
        const result = await git.run(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', from, target]);
        const [tree = '', ...conflicts] = result.stdout.toString('utf8').split('\0').filter(Boolean);
        if (result.code === 1) {
          return { ok: false, reason: `These files changed in both "${row.startBranch}" and "${row.branch}": ${listPaths(conflicts)}. Nothing was merged. Merge "${row.startBranch}" into "${row.branch}" yourself, then try again.` };
        }
        if (result.code !== 0) return { ok: false, reason: `Git could not merge "${row.branch}" into "${row.startBranch}".` };
        const owner = { name: git.setting('user.name') || HUB.name, email: git.setting('user.email') || HUB.email };
        const commit = await commitTree(git, tree, [from, target], owner, `Merge room "${rooms.get(roomId).name}"`);
        const pending: Pending = {
          save: { target, from: row.lastCommit, headRef: `refs/heads/${row.branch}`, head: row.lastCommit },
          merge: { ref, from, commit, tasks: all.filter((task) => task.status === 'done' && task.mergedAt === null).map((task) => task.id) },
        };
        setPending.run(JSON.stringify(pending), roomId);
        if (!(await settle(git, roomId))) return { ok: false, reason: `"${row.startBranch}" changed during the merge. Try again.` };
        return { ok: true, commit, ...(unfinished.length > 0 && { unfinished }) };
      });
    },
    hookChanges(roomId) {
      rooms.get(roomId);
      return (selectHooks.all(roomId) as HookRow[]).map(toHookChange);
    },
    async decideHookChange(id, decision, reason) {
      const found = selectHook.get(id) as HookRow | undefined;
      if (!found) throw new HubError('not_found', `There is no hook change "${id}".`);
      const { roomId, agentId, taskId, status } = found;
      const known = toHookChange(found);
      if (decision === 'discard' ? status === 'discarded' : status === 'keeping' || status === 'kept') return known;
      if (status !== 'pending') throw new HubError('conflict', 'This change was already decided.');
      const names = listPaths(known.files.map(({ path }) => path));
      if (decision === 'discard') {
        const note = reason?.trim() || null;
        if (note) checkText('Reason', note, 4);
        db.tx(() => {
          setHook.run('discarded', note, null, now(), id, 'pending');
          announceHook(id);
          if (note) messages.send({ roomId, from: 'hub', to: agentId, text: `The user discarded your change to ${names}.\nReason: ${note}`, taskId: taskId ?? undefined });
        });
        return toHookChange(selectHook.get(id) as HookRow);
      }
      if (known.problem) throw new HubError('invalid', known.problem);
      const row = getOpen(roomId);
      db.tx(() => {
        setHook.run('keeping', null, null, now(), id, 'pending');
        announceHook(id);
      });
      // Otherwise it is put in place when that turn ends.
      if (!holderRow(roomId)) {
        await locked(row.rootKey, async () => {
          await finishPending(getOpen(roomId)).catch((error) => pause(row, messageOf(error)));
          await passOn(roomId);
        });
      }
      return toHookChange(selectHook.get(id) as HookRow);
    },
    async recover() {
      await Promise.all(selectOpen.all().map(toRow).map((row) => locked(row.rootKey, async () => {
        indexAt.delete(indexPath(row));
        try {
          if (row.status === 'opening') {
            const git = await openGit(row, env);
            const { headRef, tip } = await readPlace(git, row);
            // Otherwise the owner starts the room again, which goes on with the same branch.
            if (headRef !== `refs/heads/${row.branch}` || tip !== row.lastCommit) return void setStatus.run('closed', row.roomId);
            markOpen(row.roomId);
          }
          await finishPending(row);
        } catch (error) {
          if (!(error instanceof HubError)) console.error(`Recovering the folder "${row.root}" failed:`, error);
          pause(row, `The hub stopped while it was saving work, and can't finish that. ${messageOf(error)}`);
        }
        await passOn(row.roomId);
      })));
    },
  };

  function getActive(turn: number): TurnRow {
    const row = selectTurn.get(turn) as TurnRow | undefined;
    if (row?.status !== 'active') throw stale(turn);
    return row;
  }

  async function saveNotes(git: Git, row: Row): Promise<void> {
    const { notes: changed } = await readChanges(git, row, row.lastCommit);
    const target = await makeCommit(git, row, row.lastCommit, changed, HUB, 'Update shared notes');
    if (!target) return;
    const save = { target, from: row.lastCommit, headRef: `refs/heads/${row.branch}`, head: row.lastCommit };
    setPending.run(JSON.stringify({ save } satisfies Pending), row.roomId);
    await settle(git, row.roomId);
  }
}

/** A line of `.git/info/exclude` for something in the project's `.hub` folder. */
function excludeLine({ prefix }: Repo, name: string): string {
  return `/${prefix.replace(/[\\*?[\]!# ]/g, '\\$&')}.hub/${name}`;
}

function stale(turn: number): HubError {
  return new HubError('stale_lease', `Turn ${turn} is over or isn't yours. Ask for the folder again before changing files.`);
}

function toRow(row: Record<string, unknown>): Row {
  return { ...row, indexStale: row.indexStale === 1, pending: row.pending === null ? null : JSON.parse(String(row.pending)) } as Row;
}

/** Ties a commit to its task, if it has one. */
const taskLine = ({ taskId }: { taskId: string | null }) => (taskId === null ? '' : `Hub-Task: ${taskId}\n`);

function toTurn({ turn, roomId, agentId, taskId, startedAt, status }: TurnRow): Turn {
  return { turn: turn!, roomId, agentId, taskId, since: startedAt!, ending: status === 'closing' };
}

const toOpenFolder = ({ root, branch, startBranch }: Row): OpenFolder => ({ root, branch, startBranch });

/** `links` remembers which folders are links. `tokens` holds hashes of the agents' tokens. */
async function whyLeftOut(root: string, path: string, links: Map<string, boolean>, tokens: Set<string>): Promise<string | undefined> {
  if (path.endsWith('/')) return 'it is a git repository of its own';
  const reason = whyNeverCommitted(path);
  if (reason) return reason;
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) {
    const folder = parts.slice(0, i).join('/');
    let isLink = links.get(folder);
    if (isLink === undefined) {
      isLink = (await lstat(join(root, folder)).catch(() => null))?.isSymbolicLink() ?? false;
      links.set(folder, isLink);
    }
    // Git follows a Windows junction, so files from anywhere on the disk could be committed.
    if (isLink) return `"${folder}" is a link to another folder`;
  }
  const info = await stat(join(root, path)).catch(() => null);
  if (tokens.size === 0 || !info?.isFile() || info.size > MAX_SEARCHED_BYTES) return undefined;
  const text = await readFile(join(root, path), 'latin1').catch(() => '');
  const words = text.match(/(?<![\w-])[\w-]{43}(?![\w-])/g) ?? [];
  const holdsToken = words.some((word) => tokens.has(createHash('sha256').update(word).digest('hex')));
  return holdsToken ? "it contains an agent's hub token" : undefined;
}

/** An entry as the notes module writes it, unless it mentions an earlier outside change. */
function entryInFile(note: Note): string {
  return `${noteEntry(note)}\n<!-- hub note ${note.id} -->`;
}

function listPaths(paths: string[]): string {
  const shown = paths.slice(0, 5).map((path) => path.replace(/\p{Cc}/gu, '?')).join(', ');
  return paths.length > 5 ? `${shown} and ${paths.length - 5} more` : shown;
}

/** Git shows the first line as the title, so a long one is repeated in full below it. */
function subjectOf(summary: string): string {
  const text = summary.trim();
  const [first = ''] = text.split(/\r?\n/);
  if (first.length <= 72) return /\n/.test(text) ? text.replace(/\r?\n/, '\n\n').replace(/\n{3,}/, '\n\n') : text;
  return `${first.slice(0, 69).trimEnd()}...\n\n${text}`;
}

/** Letters, digits, "-" and "_", as Windows and git both allow. Empty if nothing is left. */
function toBranchPart(name: string): string {
  const text = name.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}_-]+/gu, '-');
  const part = [...text].slice(0, 50).join('').replace(/^-+|-+$/g, '');
  return /^(con|prn|aux|nul|com\d|lpt\d)$/.test(part) ? `${part}-room` : part;
}

/** Such as "@1798300000 +0530", in this PC's time zone. */
function gitDate(at: number): string {
  const offset = -new Date(at).getTimezoneOffset();
  const two = (part: number) => String(Math.floor(part)).padStart(2, '0');
  const size = Math.abs(offset);
  return `@${Math.floor(at / 1000)} ${offset < 0 ? '-' : '+'}${two(size / 60)}${two(size % 60)}`;
}

function messageOf(error: unknown): string {
  return error instanceof HubError ? error.message : 'Something unexpected went wrong; the hub\'s log has the details.';
}
