import { lstat, open, readlink, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HubError } from '../shared/types.ts';
import { findProgram, runProcess } from './adapters/process.ts';
import { gitEnv, gitGuards } from './policy.ts';

export type FileList = {
  /** The folder listed, or '' for the whole project. */
  path: string;
  /** Paths from the project folder, with '/'. A name ending in '/' is a link to a folder or a separate git repository. */
  files: string[];
  /** Only when the list was cut: how many files each folder directly under `path` holds. */
  folders?: Record<string, number>;
  note?: string;
};
export type FileText = { path: string; fromLine: number; toLine: number; totalLines: number; text: string; note?: string };
export type FileMatches = { matches: { path: string; line: number; text: string }[]; note?: string };

export type Files = {
  /** Every file in the project or one folder, without git-ignored ones. */
  list(agentId: string, input?: { path?: string }): Promise<FileList>;
  read(agentId: string, input: { path: string; fromLine?: number; lines?: number }): Promise<FileText>;
  /** Lines containing `text` in any letter case, in files that `list` would show. */
  search(agentId: string, input: { text: string; path?: string }): Promise<FileMatches>;
};

export const fileLimits = {
  /** Larger files are neither shown nor searched. */
  maxFileBytes: 2 * 1024 * 1024,
  /** Per answer, so that one call can't fill an agent's memory. */
  maxCharacters: 50_000,
  maxFiles: 1000,
  maxMatches: 200,
  searchMs: 10_000,
  gitMs: 10_000,
};
type Limits = typeof fileLimits;

const MAX_PATH_LENGTH = 1000;
const MAX_SEARCH_LENGTH = 500;
const MAX_SHOWN_LINE = 300;
const MAX_LINKS = 20;
const MAX_PROJECT_FILES = 200_000;
const MAX_FOLDERS = 200;
/** Files read at the same time during a search. */
const BATCH = 32;

/** An existing file or folder inside the project, after following links. */
type Place = { full: string; names: string[]; isFolder: boolean };

/** The hub's file tools for agents that have no shell. `root` gives the project folder of an agent's room. */
export function createFiles(root: (agentId: string) => string, overrides: Partial<Limits> = {}): Files {
  const limits = { ...fileLimits, ...overrides };

  async function projectOf(agentId: string): Promise<string> {
    const folder = root(agentId);
    try {
      return await realpath(folder);
    } catch (error) {
      if (!isFileError(error)) throw error;
      throw new HubError('not_found', "The room's project folder can't be opened. Tell the user.");
    }
  }

  /** What git doesn't ignore in the folder or file at `place`, sorted, without protected files. */
  async function visible(project: string, place: Place): Promise<string[]> {
    const wanted = place.names.join('/').toLowerCase();
    const names = new Set<string>();
    for (const name of await gitFiles(project, limits.gitMs)) {
      const key = name.toLowerCase();
      if (wanted && key !== wanted && !key.startsWith(`${wanted}/`)) continue;
      const parts = splitPath(name);
      if (!nameProblem(parts) && !isProtected(parts)) names.add(name);
    }
    return (await withoutLinkedFolders(project, names)).sort((a, b) => (a < b ? -1 : 1));
  }

  return {
    async list(agentId, { path = '' } = {}) {
      const project = await projectOf(agentId);
      const place = await find(project, parsePath(path));
      const shownPath = place.names.join('/');
      if (!place.isFolder) throw new HubError('invalid', `"${shownPath}" is a file. Use hub_read_file to read it.`);

      const names = await visible(project, place);
      const folders = new Map<string, Promise<Place>>();
      const files: string[] = [];
      let characters = 0;
      let next = 0;
      for (; next < names.length; next++) {
        const name = names[next]!;
        const entry = await findListed(project, splitPath(name), folders);
        // Git also lists files deleted since the last commit, and links that lead out of the project.
        if (!entry) continue;
        const shown = entry.isFolder ? `${name.replace(/\/$/, '')}/` : name;
        characters += shown.length;
        if (files.length === limits.maxFiles || (files.length > 0 && characters > limits.maxCharacters)) break;
        files.push(shown);
      }

      const result: FileList = { path: shownPath, files };
      if (next < names.length) {
        result.folders = countFolders(names, place.names.length);
        result.note = `Only the first ${files.length} of ${names.length} files are shown. Pass one of the folders as path to see the rest.`;
      } else if (files.length === 0) {
        result.note = shownPath ? NOTHING_LISTED : 'The project has no files yet, or git ignores all of them.';
      } else if (files.length === 1 && files[0] === `${shownPath}/`) {
        result.note = 'This folder is a separate git repository, so its files are not listed. hub_read_file can read them.';
      }
      return result;
    },

    async read(agentId, { path, fromLine = 1, lines = Number.MAX_SAFE_INTEGER }) {
      for (const [name, value] of Object.entries({ fromLine, lines })) {
        if (!Number.isInteger(value) || value < 1) throw new HubError('invalid', `${name} must be a whole number of at least 1.`);
      }
      const project = await projectOf(agentId);
      const place = await find(project, parsePath(path));
      const shownPath = place.names.join('/');
      if (place.isFolder) throw new HubError('invalid', `"${shownPath}" is a folder. Use hub_list_files to see what is in it.`);
      const content = await readText(place, limits.maxFileBytes);
      if ('problem' in content) throw new HubError('invalid', `"${shownPath}" ${content.problem}`);

      const all = splitLines(content.text);
      if (all.length === 0) return { path: shownPath, fromLine: 1, toLine: 0, totalLines: 0, text: '', note: 'The file is empty.' };
      if (fromLine > all.length) throw new HubError('invalid', `"${shownPath}" has only ${all.length} lines.`);

      const notes: string[] = [];
      const shown: string[] = [];
      let characters = 0;
      for (const line of all.slice(fromLine - 1, fromLine - 1 + lines)) {
        characters += line.length + 1;
        if (characters > limits.maxCharacters + 1) {
          if (shown.length > 0) break;
          notes.push(`Line ${fromLine} has ${line.length} characters; only the first ${limits.maxCharacters} are shown.`);
          shown.push(line.slice(0, limits.maxCharacters));
          break;
        }
        shown.push(line);
      }
      const toLine = fromLine + shown.length - 1;
      if (toLine < all.length) notes.push(`This is not the whole file. Continue with fromLine ${toLine + 1}.`);
      if (content.text.includes('\r\n')) notes.push('The file uses Windows (CRLF) line endings.');
      const result: FileText = { path: shownPath, fromLine, toLine, totalLines: all.length, text: shown.join('\n') };
      if (notes.length > 0) result.note = notes.join(' ');
      return result;
    },

    async search(agentId, { text, path = '' }) {
      if (!text.trim()) throw new HubError('invalid', 'Give the text to search for.');
      if (/[\r\n]/.test(text)) throw new HubError('invalid', 'Search for text within one line.');
      if (text.length > MAX_SEARCH_LENGTH) throw new HubError('invalid', `Search for at most ${MAX_SEARCH_LENGTH} characters.`);
      const project = await projectOf(agentId);
      const place = await find(project, parsePath(path));
      const names = await visible(project, place);
      if (names.length === 0) return { matches: [], note: NOTHING_LISTED };

      const deadline = performance.now() + limits.searchMs;
      const wanted = text.toLowerCase();
      const folders = new Map<string, Promise<Place>>();
      const matches: FileMatches['matches'] = [];
      let characters = 0;
      let skipped = 0;
      let stopped = '';

      for (let from = 0; from < names.length && !stopped; from += BATCH) {
        if (performance.now() >= deadline) {
          stopped = `The search ran out of time after ${from} of ${names.length} files. Pass a folder as path to search less.`;
          break;
        }
        const batch = names.slice(from, from + BATCH);
        const contents = await Promise.all(batch.map((name) => readListed(project, name, folders, limits.maxFileBytes)));
        for (const [index, content] of contents.entries()) {
          if (!content) continue;
          if ('problem' in content) skipped++;
          else if (content.text.toLowerCase().includes(wanted)) {
            for (const [number, line] of splitLines(content.text).entries()) {
              const at = line.toLowerCase().indexOf(wanted);
              if (at === -1) continue;
              const shown = aroundMatch(line, at);
              characters += batch[index]!.length + shown.length;
              if (matches.length === limits.maxMatches || (matches.length > 0 && characters > limits.maxCharacters)) {
                stopped = `Only the first ${matches.length} matches are shown. Search for something more specific, or pass a folder as path.`;
                break;
              }
              matches.push({ path: batch[index]!, line: number + 1, text: shown });
            }
          }
          if (stopped) break;
        }
      }

      const notes = [stopped];
      if (skipped > 0) {
        notes.push(`${skipped} ${skipped === 1 ? 'file was' : 'files were'} not searched: binary, not UTF-8, unreadable or over ${megabytes(limits.maxFileBytes)}.`);
      }
      const note = notes.filter(Boolean).join(' ');
      return note ? { matches, note } : { matches };
    },
  };
}

/**
 * Whether an agent may use this file with its own tools: inside the project after following links, and not
 * protected. For 'edit' it may not exist yet, and the hub's own notes are left out. Never throws.
 */
export async function mayUse(root: string, path: string, how: 'read' | 'edit'): Promise<boolean> {
  try {
    const project = await realpath(root);
    // Looks only at the text first, so that a network path is never contacted.
    const names = namesInside(root, resolve(root, path)) ?? namesInside(project, resolve(project, path));
    if (!names || nameProblem(names) || isProtected(names)) return false;
    const isNote = (parts: string[]) => parts[0]?.toLowerCase() === '.hub';
    for (let count = names.length; count >= 0; count--) {
      try {
        const place = await find(project, names.slice(0, count));
        if (how === 'read') return true;
        return !isNote(names) && !isNote(place.names) && place.isFolder === count < names.length;
      } catch (error) {
        const isMissing = error instanceof HubError && error.code === 'not_found';
        if (!isMissing || how === 'read') return false;
      }
    }
    return false;
  } catch {
    return false;
  }
}

const NOTHING_LISTED = 'Nothing to show: this path is empty or ignored by git. hub_read_file can still read a file by its exact path.';

const splitPath = (path: string) => path.split(/[\\/]+/).filter((name) => name !== '' && name !== '.');

/** Turns an agent's path into names below the project folder, without looking at the disk. */
function parsePath(path: string): string[] {
  if (path.length > MAX_PATH_LENGTH) throw new HubError('invalid', 'The path is too long.');
  // A drive, a network folder or a device, in any of the ways Windows writes them.
  if (/^(?:[\\/]|[a-z]:)/i.test(path)) throw outsideProject();
  const names = splitPath(path);
  const problem = nameProblem(names);
  if (problem) throw problem;
  if (isProtected(names)) throw protectedFile();
  return names;
}

const outsideProject = () =>
  new HubError('forbidden', 'Only files inside the project folder can be used. Give a path from that folder, such as "src/app.ts".');
const protectedFile = () =>
  new HubError('forbidden', 'This file is off limits: .env files, the .git folder and agent connection settings can hold secrets.');

const RESERVED = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)$/i;

/** Windows reads some names as something else than they say: a device, a hidden stream or another file. */
function nameProblem(names: string[]): HubError | null {
  if (names.includes('..')) return outsideProject();
  for (const name of names) {
    if (/[<>:"|?*\x00-\x1f]/.test(name)) return new HubError('invalid', 'The path contains a character that file names can\'t have.');
    if (/[. ]$/.test(name)) return new HubError('invalid', 'A name in the path ends in a dot or space, which Windows drops.');
    if (RESERVED.test(name.split('.')[0]!.trimEnd())) return new HubError('invalid', 'The path contains a name that Windows reserves for a device.');
  }
  return null;
}

/** Files that hold a token or a server's login, wherever they are in the project. */
const CONNECTION_FILES = ['.mcp.json', 'mcp.json', 'mcp_config.json'];

function isProtected(names: string[]): boolean {
  const lower = names.map((name) => name.toLowerCase());
  return (
    lower.some((name) => name === '.git' || name.startsWith('.env') || CONNECTION_FILES.includes(name)) ||
    `/${lower.join('/')}/`.includes('/.agents/agents/hubworker/')
  );
}

/**
 * Finds a file or folder, following links only while they stay inside the project, so nothing
 * outside is even looked at. `project` must be a real path.
 */
async function find(project: string, names: string[]): Promise<Place> {
  try {
    const waiting = [...names];
    let walked: string[] = [];
    let links = 0;
    while (waiting.length > 0) {
      walked.push(waiting.shift()!);
      const full = join(project, ...walked);
      if (!(await lstat(full)).isSymbolicLink()) continue;
      if (++links > MAX_LINKS) throw new HubError('invalid', 'The path goes through too many links.');
      const target = namesInside(project, resolve(dirname(full), await readlink(full)));
      if (!target) throw outsideProject();
      waiting.unshift(...target);
      walked = [];
    }

    // Windows has the last word on where this is and how it is spelled.
    const full = await realpath(join(project, ...walked));
    const real = namesInside(project, full);
    if (!real) throw outsideProject();
    if (isProtected(real)) throw protectedFile();
    if (real.join('/').toLowerCase() !== walked.join('/').toLowerCase()) {
      throw new HubError('invalid', 'Use the full name of the file, not a short one such as "LONGNA~1.TXT".');
    }
    return { full, names: real, isFolder: (await stat(full)).isDirectory() };
  } catch (error) {
    throw fileError(error);
  }
}

/** The names leading from the project folder to `path`, or null if it is somewhere else. */
function namesInside(project: string, path: string): string[] | null {
  const way = relative(project, path);
  if (way === '') return [];
  const names = way.split(sep);
  return isAbsolute(way) || names[0] === '..' ? null : names;
}

/** Like `find`, for a name that git listed. Remembers folders, and returns null if it can't be used. */
async function findListed(project: string, names: string[], folders: Map<string, Promise<Place>>): Promise<Place | null> {
  try {
    const parentNames = names.slice(0, -1);
    const key = parentNames.join('/');
    let parent = folders.get(key);
    if (!parent) folders.set(key, (parent = find(project, parentNames)));
    const folder = await parent;
    const full = join(folder.full, names.at(-1)!);
    const info = await lstat(full);
    if (info.isSymbolicLink()) return await find(project, names);
    return { full, names: [...folder.names, names.at(-1)!], isFolder: info.isDirectory() };
  } catch (error) {
    if (fileError(error) instanceof HubError) return null;
    throw error;
  }
}

/**
 * Git walks through Windows junctions, so its list can contain files from outside the project, or the
 * same file twice. Replaces what it found behind a link with the link itself, or nothing if it leads out.
 */
async function withoutLinkedFolders(project: string, names: Set<string>): Promise<string[]> {
  const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
  const levels: Set<string>[] = [];
  for (const name of names) {
    for (let folder = parentOf(name); folder; folder = parentOf(folder)) {
      const level = (levels[folder.split('/').length] ??= new Set());
      if (level.has(folder)) break;
      level.add(folder);
    }
  }

  const links: string[] = [];
  const behindLink = new Set<string>();
  // From the top down, so that nothing behind a link is touched.
  for (const level of levels.filter(Boolean)) {
    const folders = [...level].filter((folder) => {
      if (behindLink.has(parentOf(folder))) behindLink.add(folder);
      return !behindLink.has(folder);
    });
    for (let from = 0; from < folders.length; from += BATCH) {
      await Promise.all(
        folders.slice(from, from + BATCH).map(async (folder) => {
          const info = await lstat(join(project, folder)).catch(() => null);
          if (!info?.isSymbolicLink()) return;
          behindLink.add(folder);
          links.push(folder);
        }),
      );
    }
  }

  const kept = [...names].filter((name) => !behindLink.has(parentOf(name)));
  for (const link of links) {
    if (await findListed(project, splitPath(link), new Map())) kept.push(`${link}/`);
  }
  return kept;
}

async function readListed(project: string, name: string, folders: Map<string, Promise<Place>>, maxBytes: number): Promise<Content | null> {
  const place = await findListed(project, splitPath(name), folders);
  if (!place || place.isFolder) return null;
  try {
    return await readText(place, maxBytes);
  } catch (error) {
    if (error instanceof HubError) return { problem: error.message };
    throw error;
  }
}

type Content = { text: string } | { problem: string };

async function readText(place: Place, maxBytes: number): Promise<Content> {
  try {
    const file = await open(place.full, 'r');
    try {
      const info = await file.stat({ bigint: true });
      // The path may have been swapped for a link since it was checked, so check what was really opened.
      const now = await realpath(place.full);
      const same = await stat(now, { bigint: true });
      if (now.toLowerCase() !== place.full.toLowerCase() || same.ino !== info.ino || same.dev !== info.dev) {
        throw new HubError('conflict', 'The file was replaced while it was being read. Try again.');
      }
      if (info.size > BigInt(maxBytes)) {
        const size = megabytes(Number(info.size));
        return { problem: `is too large to show: ${size}, and the limit is ${megabytes(maxBytes)}.` };
      }
      return decode(await file.readFile());
    } finally {
      await file.close();
    }
  } catch (error) {
    throw fileError(error);
  }
}

function decode(bytes: Buffer): Content {
  const mark = bytes.toString('hex', 0, 2);
  if (mark === 'fffe' || mark === 'feff') return { problem: 'is UTF-16 text. The hub shows only UTF-8 text.' };
  if (bytes.includes(0)) return { problem: 'is a binary file, so it has no text to show.' };
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return { problem: 'is not UTF-8 text. It is binary, or uses an older encoding such as Windows-1252.' };
  }
}

/** A line ending at the end of the text doesn't start another line. */
function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function aroundMatch(line: string, at: number): string {
  if (line.length <= MAX_SHOWN_LINE) return line;
  const start = Math.max(0, at - 100);
  const end = start + MAX_SHOWN_LINE;
  return `${start > 0 ? '…' : ''}${line.slice(start, end)}${end < line.length ? '…' : ''}`;
}

function countFolders(names: string[], depth: number): Record<string, number> {
  const counts = new Map<string, number>();
  for (const name of names) {
    const parts = name.split('/');
    if (parts.length <= depth + 1) continue;
    const folder = parts.slice(0, depth + 1).join('/');
    if (counts.has(folder) || counts.size < MAX_FOLDERS) counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  return Object.fromEntries(counts);
}

const megabytes = (bytes: number) => `${Number((bytes / 1024 / 1024).toFixed(1))} MB`;

/** Tracked files, and new ones that aren't ignored. Runs git without a shell and without the project's hooks or programs. */
async function gitFiles(project: string, timeoutMs: number): Promise<string[]> {
  const env = gitEnv(process.env);
  // Messages are compared below, so they must not be translated.
  env.LC_ALL = 'C';
  const git = findProgram('git', env);
  if (!git) throw new HubError('conflict', 'Git was not found, so files can\'t be listed. Tell the user to install it.');

  const names: string[] = [];
  const result = await runProcess({
    file: git,
    args: [...gitGuards, '-c', 'core.quotePath=false', 'ls-files', '--cached', '--others', '--exclude-standard'],
    cwd: project,
    env,
    timeoutMs,
    onLine: (name) => {
      if (names.length === MAX_PROJECT_FILES) {
        throw new HubError('conflict', `The project has over ${MAX_PROJECT_FILES} files. Ask the user to add generated folders to .gitignore.`);
      }
      names.push(name);
    },
  });
  if (result.timedOut) throw new HubError('conflict', 'Git took too long to list the files. Try again, or read a file by its path.');
  if (result.code === 0) return names;
  if (/not a git repository/i.test(result.stderrTail)) {
    throw new HubError('conflict', 'The project folder is not a git repository, so the hub can\'t tell which files are ignored. Ask the user to run "git init" there.');
  }
  if (/dubious ownership/i.test(result.stderrTail)) {
    throw new HubError('conflict', 'Git refuses this project folder because another Windows user owns it. Tell the user.');
  }
  throw new HubError('conflict', 'Git could not list the files. Ask the user to run "git status" in the project folder.');
}

function isFileError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && 'syscall' in error;
}

/** Windows' own messages contain full paths, so they are replaced. An error that isn't about a file is a bug, and stays. */
function fileError(error: unknown): unknown {
  if (!isFileError(error)) return error;
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return new HubError('not_found', 'There is no such file or folder in the project.');
  return new HubError('conflict', `Windows could not open the file (${error.code}). Another program may be using it.`);
}
