import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { findProgram, type Env } from '../server/adapters/process.ts';

const PROJECT = fileURLToPath(new URL('../..', import.meta.url));

export type SetupOptions = {
  env: Env;
  /** Runs npm in the hub's own folder and returns what it printed. */
  npm(args: string[]): Promise<string>;
  /** Null if there is nobody to ask. */
  confirm: ((question: string) => Promise<boolean>) | null;
  say(text: string): void;
};

/** Makes "hub" work in every folder, once the owner agrees. Returns the exit code. */
export async function setUp({ env, npm, confirm, say }: SetupOptions): Promise<number> {
  const folder = (await npm(['prefix', '-g'])).trim();
  const known = findProgram('hub', env);
  if (known) {
    const isOurs = dirname(known).toLowerCase() === resolve(folder).toLowerCase() && existsSync(join(folder, 'node_modules', 'agent-hub'));
    say(isOurs ? '"hub" already works in every folder.' : `Another program is already called "hub": ${known}. Nothing was changed.`);
    return isOurs ? 0 : 1;
  }
  const isOnPath = Object.entries(env).some(([name, value]) => name.toUpperCase() === 'PATH' && (value ?? '').split(';').some((entry) => {
    const place = entry.trim().replace(/^"|"$/g, '');
    return place !== '' && resolve(place).toLowerCase() === resolve(folder).toLowerCase();
  }));
  say([
    'This makes "hub" work in every folder.',
    `It runs "npm link", which adds the command to ${folder} and links it to ${PROJECT}.`,
    isOnPath
      ? 'That folder is already on your PATH, so your PATH stays as it is.'
      : 'That folder is not on your PATH. This program doesn\'t change your PATH, so you will have to add the folder yourself.',
    'To undo it later: npm unlink -g agent-hub',
  ].join('\n'));
  if (!confirm) {
    say('Nothing was changed. Run this in a terminal to approve it.');
    return 1;
  }
  if (!(await confirm('Add the command? (y/n) '))) {
    say('Nothing was changed.');
    return 1;
  }
  await npm(['link']);
  say(isOnPath
    ? 'Done. Open a new terminal in any project and type "hub".'
    : `The command was added. Now add this folder to your PATH under "Edit environment variables for your account" in Windows, then open a new terminal:\n${folder}`);
  return 0;
}

export function setUpHere(): Promise<number> {
  const { env } = process;
  const found = findProgram('npm', env);
  const script = found && join(dirname(found), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (!script || !existsSync(script)) throw new Error('npm was not found where it is normally installed. It comes with Node.js.');
  const canAsk = process.stdin.isTTY && process.stdout.isTTY;
  return setUp({
    env,
    async npm(args) {
      // Its script is started directly, because npm itself is a batch file and needs a shell.
      const { stdout } = await promisify(execFile)(process.execPath, [script, ...args], { cwd: PROJECT, windowsHide: true });
      return stdout;
    },
    confirm: canAsk ? async (question) => {
      const input = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return /^y(es)?$/i.test((await input.question(question)).trim());
      } finally {
        input.close();
      }
    } : null,
    say: (text) => console.log(text),
  });
}
