import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export type TrustOptions = {
  /** The project folder the room is for. */
  folder: string;
  dataDir: string;
  confirm(question: string): Promise<boolean>;
  say(text: string): void;
  home?: string;
};

/** Asks once per folder whether agents may work there. Only a yes is remembered. */
export async function askTrust({ folder, dataDir, confirm, say, home = homedir() }: TrustOptions): Promise<boolean> {
  const path = resolve(folder);
  const file = join(dataDir, 'trusted-folders.json');
  if (readTrusted(file).some((known) => isSame(known, path))) return true;
  const inside = relative(path, resolve(home));
  const isDrive = dirname(path) === path;
  // The user folder, or one that holds it, such as C:\Users.
  const isWide = isDrive || inside === '' || (!inside.startsWith('..') && !isAbsolute(inside));
  say([
    'Do you trust this folder?',
    `  ${path}`,
    ...(isWide ? [`Careful: this is ${isDrive ? 'a whole drive' : 'your user folder or holds it'}, not one project. Agents could change your personal files.`, 'To work on one project, answer n and run "hub" in its folder.'] : []),
    'Agents you add here can read and change its files, and run its code. Files in it can also steer them, so trust only folders whose content you know.',
  ].join('\n'));
  if (!(await confirm('Trust this folder? (y/n) '))) {
    say('Not opened. Nothing in the folder was changed.');
    return false;
  }
  mkdirSync(dataDir, { recursive: true });
  // Read again, because another window may have added one meanwhile.
  writeFileSync(file, `${JSON.stringify([...readTrusted(file), path], null, 2)}\n`);
  return true;
}

function readTrusted(file: string): string[] {
  try {
    const known: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(known) ? known.filter((entry) => typeof entry === 'string') : [];
  } catch {
    // Missing or damaged, so it asks again.
    return [];
  }
}

const isSame = (a: string, b: string): boolean => relative(a, b) === '';
