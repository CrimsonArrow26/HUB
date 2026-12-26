import { writeFileSync } from 'node:fs';
import { dirname, join, parse } from 'node:path';
import { expect, test } from 'vitest';
import { askTrust } from '../src/cli/trust.ts';
import { tempDir } from './helpers.ts';

function setup() {
  const dataDir = join(tempDir(), 'data');
  const home = tempDir();
  const said: string[] = [];
  let asked = 0;
  const ask = (folder: string, answer: boolean) => askTrust({ folder, dataDir, home, confirm: async () => (asked++, answer), say: (text) => said.push(text) });
  return { dataDir, home, ask, asked: () => asked, last: () => said.at(-1)! };
}

test('a folder is asked about until the owner trusts it, and others are still asked about', async () => {
  const { ask, asked, last, dataDir } = setup();
  const folder = tempDir();
  expect(await ask(folder, false)).toBe(false);
  expect(last()).toContain('Not opened');
  expect(await ask(folder, true)).toBe(true);
  expect(last()).toContain(folder);
  expect(last()).not.toContain('Careful');
  expect(await ask(folder.toUpperCase(), false)).toBe(true);
  expect(asked()).toBe(2);
  expect(await ask(join(folder, 'other'), false)).toBe(false);
  // A damaged list trusts nothing.
  writeFileSync(join(dataDir, 'trusted-folders.json'), '{"a"');
  expect(await ask(folder, false)).toBe(false);
});

test('the user folder, what holds it and a whole drive come with a warning', async () => {
  const { ask, home, last } = setup();
  for (const [folder, what] of [[home, 'user folder'], [dirname(home), 'user folder'], [parse(home).root, 'whole drive']] as const) {
    await ask(folder, true);
    expect(last()).toContain('Careful');
    expect(last()).toContain(what);
  }
  await ask(join(home, 'project'), true);
  expect(last()).not.toContain('Careful');
});
