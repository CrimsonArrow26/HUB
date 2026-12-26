import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, readlink, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { HubError } from '../shared/types.ts';
import { isCode, replaceFile, type Git, type RunOptions } from './git.ts';

/**
 * Files that make a coding tool or editor start programs by itself, such as hooks. An agent could leave one
 * behind for the owner's own tools, which would run it without the hub's approval.
 */

/** What a file holds, by hash, or where a link leads. */
export type ToolFile = { hash: string } | { link: string };
/** By path from the top of the checkout, with '/'. */
export type ToolFiles = Record<string, ToolFile>;
export type ToolFileChange = { path: string; before: ToolFile | null; after: ToolFile | null };

const TOOL_FOLDER = new RegExp(`^\\.(${[
  'claude', 'codex', 'agents?', 'gemini', 'antigravity', 'cursor', 'vscode', 'opencode', 'windsurf', 'zed', 'idea', 'devcontainer',
  'kiro', 'cline', 'roo', 'kilocode', 'continue', 'goose', 'qwen', 'amp', 'factory', 'husky', 'githooks',
].join('|')})$`, 'i');
const TOOL_FILE = /^(\.mcp\.json|\.?opencode\.jsonc?|\.aider\.conf\.ya?ml|\.envrc|\.lefthook(-local)?\.ya?ml|lefthook(-local)?\.ya?ml|.+\.code-workspace)$/i;
/** Tools keep locks and logs next to their settings. None of these can add a hook. */
const HARMLESS = /\.(txt|lock|log|jsonl|tmp)$/i;
/** Whole checkouts, which a tool reads only when it is opened there. */
const WORKTREES = /(^|\/)\.claude\/worktrees(\/|$)/i;

/** Which part of the path belongs to a tool, or -1. */
function toolPart(parts: string[]): number {
  return parts.findIndex((part, i) => TOOL_FOLDER.test(part) || (i === parts.length - 1 && TOOL_FILE.test(part)));
}

/** Changes to these are held for the owner too. They are never committed, so they are only read when named. */
export const isGitFile = (path: string): boolean => /^\.git\/(config(\.worktree)?|info\/(exclude|attributes)|hooks\/.+)$/.test(path);

export function isToolFile(path: string): boolean {
  return toolPart(path.split('/').filter(Boolean)) >= 0 && !HARMLESS.test(path) && !WORKTREES.test(path);
}

/**
 * Finds them in the whole checkout, also where git ignores them, and keeps a copy of each in `copies`.
 * Looks only at the first level of folders git ignores. `known` are paths to look at in any case.
 */
export async function readToolFiles(git: Git, root: string, index: RunOptions, copies: string, known: string[] = []): Promise<ToolFiles> {
  const list = async (...args: string[]) => (await git.text(['ls-files', '-z', ...args, '--exclude-standard'], index)).split('\0').filter(Boolean);
  const names = [...(await list('--cached', '--others')), ...(await list('--others', '--ignored', '--directory'))];
  const paths = new Set(known);
  for (const name of names) {
    if (!name.endsWith('/')) {
      if (isToolFile(name)) paths.add(name);
    } else if (toolPart(name.split('/').filter(Boolean)) >= 0) await walk(name.slice(0, -1));
    else {
      for (const entry of await readdir(join(root, name)).catch(() => [])) {
        if (toolPart([entry]) >= 0) await walk(name + entry);
      }
    }
  }

  async function walk(path: string): Promise<void> {
    if (WORKTREES.test(path)) return;
    const info = await lstat(join(root, path)).catch(() => null);
    if (!info?.isDirectory()) return void (info && paths.add(path));
    for (const entry of await readdir(join(root, path))) if (entry !== '.git') await walk(`${path}/${entry}`);
  }

  const found: ToolFiles = {};
  for (const path of paths) {
    const parts = path.split('/');
    const from = toolPart(parts);
    for (let i = 1; i <= parts.length; i++) {
      const place = parts.slice(0, i).join('/');
      const info = await lstat(join(root, place)).catch(() => null);
      if (!info) break;
      if (info.isSymbolicLink()) {
        // Above the tool's own folder, everything below belongs to another place.
        if (i > from) found[place] = { link: await readlink(join(root, place)) };
        break;
      }
      if (i < parts.length || !info.isFile() || !(isToolFile(path) || isGitFile(path))) continue;
      found[path] = await keepCopy(copies, await readFile(join(root, path)));
    }
  }
  return found;
}

export async function keepCopy(copies: string, contents: Buffer): Promise<ToolFile> {
  const hash = createHash('sha256').update(contents).digest('hex');
  const copy = join(copies, hash);
  if (!existsSync(copy)) {
    await mkdir(copies, { recursive: true });
    await replaceFile(copy, contents);
  }
  return { hash };
}

const idOf = (file: ToolFile | null | undefined) => (!file ? '' : 'link' in file ? `link:${file.link}` : file.hash);
export const isSame = (a: ToolFile | null | undefined, b: ToolFile | null | undefined): boolean => idOf(a) === idOf(b);

export function compareToolFiles(before: ToolFiles, after: ToolFiles): ToolFileChange[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    .filter((path) => !isSame(before[path], after[path]))
    .map((path) => ({ path, before: before[path] ?? null, after: after[path] ?? null }));
}

/** Makes each path what `after` says. Never writes or deletes through a link. */
export async function putToolFiles(root: string, changes: ToolFileChange[], copies: string): Promise<void> {
  const linkAbove = async (path: string) => {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const place = parts.slice(0, i).join('/');
      if ((await lstat(join(root, place)).catch(() => null))?.isSymbolicLink()) return place;
    }
    return null;
  };
  try {
    // Links first, so that nothing below is written or deleted where one leads.
    const links = changes.filter(({ before }) => before && 'link' in before);
    for (const { path } of links) await unlink(join(root, path)).catch((error: unknown) => {
      if (!isCode(error, 'ENOENT')) throw error;
    });
    for (const { path } of changes) {
      const link = await linkAbove(path);
      if (link) throw new HubError('conflict', `"${link}" is a link to another folder now, so the hub can't put "${path}" back. Undo that first.`);
    }
    for (const { path, before, after } of changes) if (!after && before && 'hash' in before) await rm(join(root, path), { force: true });
    for (const { path, after } of changes) {
      if (!after) continue;
      const full = join(root, path);
      await mkdir(dirname(full), { recursive: true });
      if ('hash' in after) await replaceFile(full, await readFile(join(copies, after.hash)));
      else {
        const target = await stat(resolve(dirname(full), after.link)).catch(() => null);
        await rm(full, { force: true });
        await symlink(after.link, full, target?.isFile() ? 'file' : 'junction');
      }
    }
  } catch (error) {
    if (error instanceof HubError) throw error;
    console.error('Changing tool settings failed:', error);
    const code = error instanceof Error && 'code' in error ? ` (${String(error.code)})` : '';
    throw new HubError('conflict', `The hub could not change these files: ${changes.map(({ path }) => path).slice(0, 5).join(', ')}${code}. Close programs that use them, then try again.`);
  }
}

const MAX_SHOWN = 100_000;

/** The change as the owner reads it. `isWhole` is false if it can't show everything. */
export async function describeChange(git: Pick<Git, 'run'>, { before, after }: ToolFileChange, copies: string): Promise<{ text: string; isWhole: boolean }> {
  if (after && 'link' in after) return { text: `Becomes a link to ${after.link}`, isWhole: false };
  if (before && 'link' in before) return { text: `Was a link to ${before.link}`, isWhole: false };
  const empty = join(copies, 'empty');
  await mkdir(copies, { recursive: true });
  await writeFile(empty, '');
  const place = (file: ToolFile | null) => (file && 'hash' in file ? join(copies, file.hash) : empty);
  const args = ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '--', place(before), place(after)];
  const { code, stdout, cut } = await git.run(args, { cutAfterBytes: MAX_SHOWN });
  if (code > 1) throw new HubError('conflict', 'Git could not compare the changed settings.');
  const output = stdout.toString('utf8').replaceAll('\r\n', '\n');
  const start = output.search(/^@@ /m);
  // An empty file has no lines to show.
  if (start < 0) return /^Binary files/m.test(output) ? { text: 'Not a text file', isWhole: false } : { text: 'Empty file', isWhole: true };
  return { text: output.slice(start).trimEnd(), isWhole: !cut };
}
