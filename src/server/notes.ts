import { createHash } from 'node:crypto';
import {
  appendFileSync, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync,
  type BigIntStats,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { agentNoteFiles, HubError, type Note, type NoteFile } from '../shared/types.ts';
import { createMessages } from './messages.ts';
import { checkText, createRooms, type Ctx } from './rooms.ts';

export type Notes = {
  /**
   * Saves a note, then adds it to its file in the project's `.hub` folder. If the file can't be written,
   * the note is kept, the owner is told once and `writePending` tries again. `by` is an agent id.
   */
  add(note: { roomId: string; by: string; file: NoteFile; title: string; text: string; taskId?: string }): Note;
  /** Oldest first. */
  list(roomId: string, file: NoteFile): Note[];
  /** Why the file is missing its latest notes, or null if it isn't. */
  problem(roomId: string, file: NoteFile): string | null;
  /** Adds notes that aren't in their files yet. Call it when the hub starts, and from time to time. */
  writePending(): void;
};

const MAX_TITLE_LENGTH = 200;
const MAX_TEXT_KB = 16;

/** The heading and first line of each file. */
const FILE_INTROS: Record<NoteFile, string> = {
  plan: "# Plans\n\nEach task's plan, added when the planner submits it.\n",
  decisions: '# Decisions\n\nChoices made, the alternatives and the reason.\n',
  risks: '# Risks\n\nWhat could go wrong, and what would prevent it.\n',
  questions: '# Questions\n\nWhat needs an answer, from the owner or another agent.\n',
  findings: '# Findings\n\nFacts learned about the code, so nobody has to rediscover them.\n',
  progress: '# Progress\n\nFinished steps, written by the hub.\n',
};

const OUTSIDE_CHANGE = '_This file was changed outside the hub before this entry._';

const NOTE_COLUMNS = `id, room_id AS roomId, file, agent_id AS "by", agent_name AS byName, agent_roles AS byRoles, title,
  text, task_id AS taskId, created_at AS createdAt`;

export function createNotes(ctx: Ctx): Notes {
  const { db, events, now, newId } = ctx;
  const rooms = createRooms(ctx);
  const messages = createMessages(ctx);
  const insertNote = db.sql.prepare(`
    INSERT INTO notes (id, room_id, project_path, file, agent_id, agent_name, agent_roles, title, text, task_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const selectNote = db.sql.prepare(`SELECT ${NOTE_COLUMNS} FROM notes WHERE id = ?`);
  const selectNotes = db.sql.prepare(`SELECT ${NOTE_COLUMNS} FROM notes WHERE room_id = ? AND file = ? ORDER BY seq`);
  const selectTask = db.sql.prepare('SELECT 1 FROM tasks WHERE id = ? AND room_id = ?');
  const selectWaitingFiles = db.sql.prepare(
    'SELECT DISTINCT project_path AS project, file FROM notes WHERE in_file = 0 ORDER BY project_path, file',
  );
  const selectWaiting = db.sql.prepare(
    `SELECT ${NOTE_COLUMNS} FROM notes WHERE project_path = ? AND file = ? AND in_file = 0 ORDER BY seq`,
  );
  const markWritten = db.sql.prepare('UPDATE notes SET in_file = 1 WHERE id = ?');
  const selectFile = db.sql.prepare('SELECT digest, problem FROM note_files WHERE project_path = ? AND file = ?');
  const selectSameProblem = db.sql.prepare('SELECT 1 FROM note_files WHERE project_path = ? AND problem = ?');
  const saveDigest = db.sql.prepare(`
    INSERT INTO note_files (project_path, file, digest) VALUES (?, ?, ?)
    ON CONFLICT DO UPDATE SET digest = excluded.digest, problem = NULL
  `);
  const saveProblem = db.sql.prepare(`
    INSERT INTO note_files (project_path, file, problem) VALUES (?, ?, ?)
    ON CONFLICT DO UPDATE SET problem = excluded.problem
  `);

  /**
   * The file is written inside the transaction that marks its notes as written. If the hub dies in
   * between, they stay unmarked, and the next call finds them by the id at the end of each entry.
   */
  function writeFile(project: string, file: NoteFile): void {
    db.tx(() => {
      const waiting = selectWaiting.all(project, file).map(toNote);
      const [first] = waiting;
      if (!first) return;
      const known = selectFile.get(project, file);
      const { projectPath } = rooms.get(first.roomId);
      let digest: string;
      try {
        digest = addEntries(projectPath, file, waiting, typeof known?.digest === 'string' ? known.digest : null);
      } catch (error) {
        const problem = describe(error, join(projectPath, '.hub', `${file}.md`));
        const told = selectSameProblem.get(project, problem) !== undefined;
        saveProblem.run(project, file, problem);
        if (told) return;
        const text = `Shared notes can't be saved in the project folder. ${problem} Work continues, and the hub adds the notes once this is fixed.`;
        messages.send({ roomId: first.roomId, from: 'hub', to: 'user', text });
        return;
      }
      saveDigest.run(project, file, digest);
      for (const { id } of waiting) markWritten.run(id);
    });
  }

  return {
    add({ roomId, by, file, title, text, taskId }) {
      // The hub's own entries repeat texts that were checked with their task.
      if ((agentNoteFiles as readonly string[]).includes(file)) {
        checkText('Note title', title);
        if (title.length > MAX_TITLE_LENGTH || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(title)) {
          throw new HubError('invalid', `A note title must be one line of up to ${MAX_TITLE_LENGTH} characters.`);
        }
        checkText('Note', text, MAX_TEXT_KB);
      }
      const id = newId();
      db.tx(() => {
        const project = projectKey(rooms.get(roomId).projectPath);
        const agent = rooms.agent(by);
        if (agent.roomId !== roomId) throw new HubError('forbidden', 'You can only add notes in your own room.');
        if (taskId !== undefined && !selectTask.get(taskId, roomId)) {
          throw new HubError('not_found', `There is no task "${taskId}" in this room.`);
        }
        insertNote.run(
          id, roomId, project, file, by, agent.name, JSON.stringify(agent.roles), title, text, taskId ?? null, now(),
        );
        events.append(roomId, 'note.added', { note: toNote(selectNote.get(id)) });
        db.afterCommit(() => writeFile(project, file));
      });
      return toNote(selectNote.get(id));
    },
    list(roomId, file) {
      rooms.get(roomId);
      return selectNotes.all(roomId, file).map(toNote);
    },
    problem(roomId, file) {
      const problem = selectFile.get(projectKey(rooms.get(roomId).projectPath), file)?.problem;
      return typeof problem === 'string' ? problem : null;
    },
    writePending() {
      for (const { project, file } of selectWaitingFiles.all()) writeFile(String(project), file as NoteFile);
    },
  };
}

/** The entry as it appears in the file, without the id that follows it. */
export function noteEntry({ byName, byRoles, title, text, taskId, createdAt }: Note): string {
  const task = taskId === null ? '' : ` - task ${taskId}`;
  const heading = `## ${localTime(createdAt)} - ${byName} (${byRoles.join(', ')})`;
  return `${heading}\n**${escapeInline(title.replace(/\s+/g, ' ').trim())}**${task}\n\n${escapeText(text)}\n`;
}

/** Such as "2026-12-26 14:05", in this PC's time zone. */
export function localTime(at: number): string {
  const date = new Date(at);
  const two = (part: number) => String(part).padStart(2, '0');
  const day = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  return `${day} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

function toNote(row: Record<string, unknown> | undefined): Note {
  return { ...row, byRoles: JSON.parse(String(row?.byRoles)) } as Note;
}

/** Rooms with the same project folder share its notes, however its path is written. */
function projectKey(projectPath: string): string {
  return resolve(projectPath).toLowerCase();
}

// --- The files ---

/**
 * Adds the notes that aren't in the file yet and returns the digest of the result. It only ever appends,
 * so an edit the owner saves at the same moment can't be lost. `known` is the digest after the last entry.
 */
function addEntries(projectPath: string, file: NoteFile, notes: Note[], known: string | null): string {
  const { path, fd } = openNotes(projectPath, file);
  try {
    let content: Buffer = readFileSync(fd);
    if (content[0] === 0xff && content[1] === 0xfe) {
      throw new HubError('conflict', `${path} is saved as UTF-16. Save it as UTF-8.`);
    }
    // Never read back: the owner may save between two steps, and the next entry must still notice.
    const append = (data: Buffer) => {
      appendFileSync(fd, data);
      content = Buffer.concat([content, data]);
    };

    let changed = known !== null && digestOf(content) !== known;
    for (const note of notes) {
      const end = endMark(note);
      const found = content.lastIndexOf(end);
      if (found >= 0) {
        // Written just before a crash, so only text after it can be an outside change.
        changed = content.subarray(found + end.length).toString().trim() !== '';
        continue;
      }
      const cutOff = missingPart(content, [wholeEntry(note, false), wholeEntry(note, true)]);
      if (cutOff) {
        append(cutOff);
      } else {
        const intro = isBlank(content) ? `${FILE_INTROS[file]}\n` : blankLineAfter(content);
        append(Buffer.from(intro + wholeEntry(note, changed)));
      }
      changed = false;
    }
    fsyncSync(fd);
    checkSameFile(fd, path, projectPath);
    // An empty digest matches nothing, so the next entry mentions the change.
    return changed ? '' : digestOf(content);
  } finally {
    closeSync(fd);
  }
}

function endMark({ id }: Note): string {
  return `<!-- hub note ${id} -->`;
}

function wholeEntry(note: Note, changed: boolean): string {
  return `${noteEntry(note)}\n${changed ? `${OUTSIDE_CHANGE}\n\n` : ''}${endMark(note)}\n`;
}

/** The rest of an entry that a crash cut off at the end of the file, or null if there is none. */
function missingPart(content: Buffer, entries: string[]): Buffer | null {
  for (const entry of entries.map((text) => Buffer.from(text))) {
    // An entry always starts on a line of its own, never at the top of the file.
    let lineEnd = Math.max(0, content.length - entry.length - 1);
    while ((lineEnd = content.indexOf('\n#', lineEnd)) >= 0) {
      const written = content.subarray(++lineEnd);
      if (written.equals(entry.subarray(0, written.length))) return entry.subarray(written.length);
    }
  }
  return null;
}

function isBlank(content: Buffer): boolean {
  return content.toString().trim() === '';
}

/** What to add so that the next text starts after a blank line. */
function blankLineAfter(content: Buffer): string {
  const end = content.subarray(-4).toString('latin1').replaceAll('\r', '');
  return end.endsWith('\n\n') ? '' : end.endsWith('\n') ? '\n' : '\n\n';
}

/** Ignores line-ending style and blank space at the end, because Git and editors change those by themselves. */
function digestOf(content: Buffer): string {
  const text = content.toString('latin1').replaceAll('\r\n', '\n').trimEnd();
  return createHash('sha256').update(text, 'latin1').digest('hex');
}

/** Opens a file for reading and adding at its end, and creates it if it is missing. */
function openNotes(projectPath: string, file: NoteFile): { path: string; fd: number } {
  const project = resolve(projectPath);
  // The project folder is never created: a missing one means a wrong path or an unplugged drive.
  if (!statSync(project, { throwIfNoEntry: false })?.isDirectory()) {
    throw new HubError('conflict', `The project folder ${project} is missing.`);
  }
  const folder = join(project, '.hub');
  if (!lstatSync(folder, { throwIfNoEntry: false })) mkdirSync(folder);
  checkFolder(folder, project);
  const path = join(folder, `${file}.md`);
  const existing = lstatSync(path, { throwIfNoEntry: false, bigint: true });
  if (existing) checkFile(existing, path);
  const fd = openSync(path, 'a+');
  try {
    checkSameFile(fd, path, project);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return { path, fd };
}

/** An agent could put a link here to make the hub write somewhere else. */
function checkFolder(folder: string, project: string): void {
  const inProject = join(realpathSync.native(project), '.hub').toLowerCase();
  if (!lstatSync(folder).isDirectory() || realpathSync.native(folder).toLowerCase() !== inProject) {
    throw new HubError('conflict', `${folder} is a link to another place, or not a folder, so the hub won't write there. Remove it.`);
  }
}

function checkFile(stat: BigIntStats, path: string): void {
  // A second name for the same file shows as a second link.
  if (!stat.isFile() || stat.nlink !== 1n) {
    throw new HubError('conflict', `${path} is a link to another file, or not a file, so the hub won't write to it. Remove it.`);
  }
}

/** Refuses if the open file isn't the one at `path`: something replaced it, or a folder above it. */
function checkSameFile(fd: number, path: string, projectPath: string): void {
  const project = resolve(projectPath);
  checkFolder(join(project, '.hub'), project);
  const [open, named] = [fstatSync(fd, { bigint: true }), lstatSync(path, { bigint: true })];
  checkFile(named, path);
  if (open.ino !== named.ino || open.dev !== named.dev) {
    throw new HubError('conflict', `${path} was replaced while the hub was writing to it.`);
  }
}

function describe(error: unknown, path: string): string {
  if (error instanceof HubError) return error.message;
  const code = error instanceof Error && 'code' in error ? String(error.code) : '';
  if (!code) throw error;
  if (['EACCES', 'EPERM', 'EROFS'].includes(code)) {
    return `The hub can't write to ${path}. Check that the file and its folder aren't read-only.`;
  }
  return `The hub can't write to ${path} (${code}).`;
}

// --- Text from agents ---

/** A run of code inside a line, or a `<` that would start a tag or comment. */
const CODE_OR_TAG = /(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|\\*<(?=[a-z/!?])/gi;
/** Optional list markers, then the fence and what follows it. */
const FENCE = /^( {0,3}(?:(?:[-*+]|\d{1,9}[.)]) +)*)(?:(`{3,})[^`]*|(~{3,}).*)$/;

/**
 * Keeps the text readable as Markdown but unable to look like a new entry, hide what comes after it, or
 * leave a code block open.
 */
function escapeText(text: string): string {
  const out: string[] = [];
  let fence: { mark: string; indent: number } | null = null;
  let afterText = false;
  const close = ({ mark, indent }: { mark: string; indent: number }) => ' '.repeat(indent) + mark;

  for (const line of cleanLines(text)) {
    if (fence) {
      const indent = line.search(/\S/);
      const run = line.trim();
      const closes = run.length >= fence.mark.length && run === fence.mark.charAt(0).repeat(run.length) && indent <= fence.indent + 3;
      // Code indented under a list ends where the list does, so a line further left may already be
      // outside it. Closing it here holds whether or not that is the case.
      const leaves = indent >= 0 && indent < fence.indent;
      if (closes || leaves) {
        out.push(leaves ? close(fence) : line);
        fence = null;
        afterText = false;
        if (closes) continue;
      } else {
        // Code stays as it is, unless a line would pass for the start of an entry.
        out.push(line.replace(/^(\s{0,3})(?=##\s+\d{4}-\d\d-\d\d)/, '$1\\'));
        continue;
      }
    }
    const opened = line.match(FENCE);
    if (opened) {
      fence = { mark: opened[2] ?? opened[3] ?? '', indent: opened[1]?.length ?? 0 };
      out.push(line);
      continue;
    }
    let safe = line.replace(/^(\s{0,3})(?=#{1,6}(?:\s|$))/, '$1\\');
    // Under a line of text, these would turn that line into a heading.
    if (afterText) safe = safe.replace(/^(\s{0,3})(?=(?:=+|-+)\s*$)/, '$1\\');
    out.push(escapeInline(safe));
    afterText = line.trim() !== '';
  }
  if (fence) out.push(close(fence));
  return out.join('\n');
}

function escapeInline(text: string): string {
  const escape = (match: string) => {
    const slashes = match.length - 1;
    // An odd number of backslashes already escapes it.
    return slashes % 2 === 1 ? match : `${match.slice(0, -1)}\\<`;
  };
  return text.replace(CODE_OR_TAG, (match, code: string | undefined) =>
    // Even in code, a comment could start if the backticks turn out to pair up differently.
    code === undefined ? escape(match) : match.replace(/\\*<(?=!--)/g, escape),
  );
}

/** Lines without control characters, and without blank ones at the start and end. */
function cleanLines(text: string): string[] {
  const lines = text
    .replace(/\r\n?|[\v\f\u0085\u2028\u2029]/g, '\n')
    .replace(/[^\P{Cc}\n\t]/gu, '')
    .trimEnd()
    .split('\n');
  return lines.slice(lines.findIndex((line) => line.trim() !== ''));
}
