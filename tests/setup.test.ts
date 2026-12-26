import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { setUp } from '../src/cli/setup.ts';
import { tempDir } from './helpers.ts';

function start({ answer = true as boolean | null, path = null as string | null } = {}) {
  const folder = join(tempDir(), 'npm');
  mkdirSync(folder);
  const [calls, said, asked]: [string[], string[], string[]] = [[], [], []];
  const run = () => setUp({
    env: { Path: `C:\\none;"${path ?? `${folder}\\`}"`, PATHEXT: '.CMD' },
    npm: async (args) => (calls.push(args.join(' ')), args[0] === 'prefix' ? `${folder}\n` : ''),
    confirm: answer === null ? null : async (question) => (asked.push(question), answer),
    say: (text) => said.push(text),
  });
  return { folder, calls, asked, run, text: () => said.join('\n') };
}

test('"hub" is linked only after a yes, and the owner reads first what will happen', async () => {
  const yes = start();
  expect(await yes.run()).toBe(0);
  expect(yes.calls).toEqual(['prefix -g', 'link']);
  expect(yes.asked).toHaveLength(1);
  expect(yes.text()).toContain(yes.folder);
  expect(yes.text()).toContain('your PATH stays as it is');
  for (const answer of [false, null]) {
    const no = start({ answer });
    expect(await no.run()).toBe(1);
    expect(no.calls).toEqual(['prefix -g']);
    expect(no.text()).toContain('Nothing was changed.');
  }
});

test('a folder that is not on PATH is named, not added', async () => {
  const s = start({ path: 'C:\\other' });
  expect(await s.run()).toBe(0);
  expect(s.text()).toContain('Now add this folder to your PATH');
});

test('a "hub" that is already there is left alone', async () => {
  const s = start();
  writeFileSync(join(s.folder, 'hub.cmd'), '');
  expect(await s.run()).toBe(1);
  expect(s.text()).toContain('Another program is already called "hub"');
  mkdirSync(join(s.folder, 'node_modules', 'agent-hub'), { recursive: true });
  expect(await s.run()).toBe(0);
  expect(s.calls).toEqual(['prefix -g', 'prefix -g']);
});
