import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Env } from './adapters/process.ts';
import { gitOutside, type GitSettings } from './git.ts';

/** What an agent changed in the project's git folder during its turn, sorted by what the hub does with it. */
export type GitChanges = {
  /** Stay as they are. One line each, without secrets, for the other agents and the owner. */
  open: string[];
  /** Can start programs or hide files, so the owner decides. Names inside the git folder. */
  held: string[];
  /** Neither can be shown to the owner as a plain change, so the old ones are put back. */
  undone: string[];
};

/**
 * Settings that only name places, branches and people. Everything else is held, because git has many settings
 * that start a program and later versions add more. Git gives keys in lower case, apart from the middle part.
 */
const HARMLESS = [
  /^remote\..+\.(url|pushurl|fetch|push|tagopt|prune|prunetags|skipfetchall)$/s,
  /^branch\..+\.(remote|pushremote|merge|rebase|description)$/s,
  /^(user\.(name|email)|pull\.(rebase|ff)|push\.(default|autosetupremote|followtags)|fetch\.prune|init\.defaultbranch|merge\.(ff|conflictstyle)|rerere\.enabled)$/,
];
/** Other forms of address can name a program, or a folder with hooks of its own. */
const PLAIN_ADDRESS = /^((https?|ssh|git):\/\/[^-\s]\S*|([\w.]+@)?[\w][\w.-]+:(?![:\\/])\S+)$/;
const isAddress = (key: string) => /^remote\..+\.(url|pushurl)$/s.test(key);
const CONFIG_FILES = ['config', 'config.worktree'];
/** These change what git sees, but the owner can read them line by line. */
const SHOWN = [...CONFIG_FILES, 'info/exclude', 'info/attributes'];
const MAX_LINES = 20;
const MAX_VALUE = 200;

/** An address without its password or anything else that could be one. */
export function hideCredentials(text: string): string {
  return text.replace(/(\w:\/\/)[^/@\s]*@/g, '$1').replace(/(\w:\/\/[^\s?#]*)[?#][^\s]*/g, '$1');
}

export async function sortGitChanges(before: GitSettings, now: GitSettings, env: Env, workFolder: string): Promise<GitChanges> {
  const changed = [...new Set([...Object.keys(before), ...Object.keys(now)])].filter((name) => before[name] !== now[name]).sort();
  const found: GitChanges = { open: [], held: [], undone: [] };
  // What is in a linked folder is somewhere else, so none of it can be judged.
  if (changed.some((name) => name.startsWith('link:'))) return { ...found, undone: changed };
  for (const name of changed) {
    if (!CONFIG_FILES.includes(name)) {
      (SHOWN.includes(name) || name.startsWith('hooks/') ? found.held : found.undone).push(name);
      continue;
    }
    const [old, next] = [await readConfig(before[name], env, workFolder), await readConfig(now[name], env, workFolder)];
    if (!old || !next) {
      found.undone.push(name);
      continue;
    }
    const keys = [...new Set([...old.keys(), ...next.keys()])].filter((key) => old.get(key)?.join('\0') !== next.get(key)?.join('\0'));
    const isHarmless = (key: string) =>
      HARMLESS.some((form) => form.test(key)) && (!isAddress(key) || (next.get(key) ?? []).every((value) => PLAIN_ADDRESS.test(value)));
    if (keys.every(isHarmless)) found.open.push(...keys.map((key) => describe(key, next.get(key))));
    else found.held.push(name);
  }
  if (found.open.length > MAX_LINES) found.open = [...found.open.slice(0, MAX_LINES), `and ${found.open.length - MAX_LINES} more`];
  return found;
}

function describe(key: string, values: string[] | undefined): string {
  const name = oneLine(key);
  if (!values) return `${name} was removed`;
  return isAddress(key) ? `${name} is now ${oneLine(values.map(hideCredentials).join(', '))}` : `${name} was changed`;
}

const oneLine = (text: string) => text.replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, MAX_VALUE);

/** The settings in one file, without following what it includes. Null if git can't read it. */
async function readConfig(contents: string | undefined, env: Env, workFolder: string): Promise<Map<string, string[]> | null> {
  const values = new Map<string, string[]>();
  if (contents === undefined) return values;
  await mkdir(workFolder, { recursive: true });
  const folder = await mkdtemp(join(workFolder, 'config-'));
  try {
    const file = join(folder, 'config');
    await writeFile(file, Buffer.from(contents, 'base64'));
    const { code, stdout } = await gitOutside(folder, env)(['config', '--file', file, '--no-includes', '--list', '-z']);
    if (code !== 0) return null;
    for (const entry of stdout.toString('utf8').split('\0').filter(Boolean)) {
      const [key = '', ...value] = entry.split('\n');
      values.set(key, [...(values.get(key) ?? []), value.join('\n')]);
    }
    return values;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
