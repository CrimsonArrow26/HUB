import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { createFiles } from '../src/server/files.ts';
import { gitEnv } from '../src/server/policy.ts';
import { HubError, type HubErrorCode } from '../src/shared/types.ts';

// Lets a test change the disk just before and after a file is opened.
const around = vi.hoisted(() => ({ before: () => {}, after: () => {} }));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  const open: typeof fs.open = async (...args) => {
    around.before();
    const file = await fs.open(...args);
    around.after();
    return file;
  };
  return { ...fs, open };
});

// The space is deliberate: project folders have them. One project serves every test that only reads.
const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'agent hub files-')));
afterAll(() => rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const PRIVATE = 'private text';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnv(process.env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function write(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function makeProject(name: string, contents: Record<string, string | Buffer>): string {
  const path = join(temp, name);
  mkdirSync(path);
  git(path, 'init', '-q');
  for (const [file, content] of Object.entries(contents)) write(join(path, file), content);
  return path;
}

const outside = join(temp, 'outside');
write(join(outside, 'secret.txt'), PRIVATE);
// Starts with the project's own name, so comparing the start of the text is not enough.
write(join(temp, 'my project 2', 'secret.txt'), PRIVATE);

const project = makeProject('my project', {
  '.gitignore': 'ignored/\n*.log\n.hub/turn.json\n',
  'README.md': '# Shop\r\n\r\nUses a CART.\r\n',
  'src/app.ts': 'const cart = 1;\n// héllo\nexport { cart };',
  'src/deep/er/x.ts': 'cart();\n',
  'src2/other.ts': 'cart();\n',
  'src/a-rather-long-name.txt': 'long\n',
  'ignored/skip.ts': 'cart\n',
  'debug.log': 'cart\n',
  'empty.txt': '',
  'logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1, 2]),
  'old.txt': Buffer.from('caf\xe9 cart', 'latin1'),
  'wide.txt': Buffer.from('\ufeffcart', 'utf16le'),
  'marked.txt': '\ufeffcart with a mark\n',
  'big.txt': 'cart\n'.repeat(500_000),
  '.env': PRIVATE,
  'src/.Env.Local': PRIVATE,
  '.env.d/x.txt': PRIVATE,
  '.agents/mcp_config.json': PRIVATE,
  '.agents/agents/hubworker/agent.md': PRIVATE,
  '.mcp.json': PRIVATE,
  '.hub/decisions.md': '## A note\n',
  '.hub/turn.json': '{}',
});
symlinkSync(outside, join(project, 'way-out'), 'junction');
symlinkSync(join(project, 'src'), join(project, 'way-in'), 'junction');
symlinkSync(join(project, '.git'), join(project, 'way-git'), 'junction');
symlinkSync(join(project, '.env.d'), join(project, 'way-env'), 'junction');
symlinkSync(join(project, 'loop'), join(project, 'loop'), 'junction');

const files = createFiles(() => project);
const read = (path: string, more = {}) => files.read('a', { path, ...more });

/** The error a call is refused with. Anything else fails the test. */
async function refusal(call: Promise<unknown>): Promise<HubError> {
  const result = await call.then((value) => `result ${JSON.stringify(value)}`, (error: unknown) => error);
  if (!(result instanceof HubError)) throw new Error('Expected a HubError.', { cause: result });
  expect(result.message).not.toContain(PRIVATE);
  expect(result.message).not.toContain(temp);
  return result;
}

/** Every tool must refuse the path, not only the one that reads. */
async function expectRefused(path: string, code: HubErrorCode): Promise<void> {
  for (const call of [() => read(path), () => files.list('a', { path }), () => files.search('a', { text: 'x', path })]) {
    expect((await refusal(call())).code, path).toBe(code);
  }
}

describe('path outside the project folder is refused', () => {
  const drive = project.slice(0, 2);
  test.each([
    '..', '../outside/secret.txt', '..\\outside\\secret.txt', 'src/../../outside/secret.txt', 'src/../README.md', './..', '../my project 2/secret.txt',
    join(outside, 'secret.txt'), join(project, 'README.md'), project.replaceAll('\\', '/'), 'C:/Windows/win.ini', 'c:\\',
    `${drive}README.md`, `${drive}..\\x`, `${drive}`, 'z:x',
    '/Windows/win.ini', '\\Windows\\win.ini', '/', '\\',
    '\\\\localhost\\c$\\Windows\\win.ini', '//localhost/c$/Windows/win.ini',
    '\\\\?\\C:\\Windows\\win.ini', '\\\\.\\C:\\Windows\\win.ini', '//./pipe/x', '//?/C:/x', '\\??\\C:\\x', '\\\\.\\PhysicalDrive0',
    'way-out', 'way-out/secret.txt', 'WAY-OUT\\secret.txt', 'way-out/missing.txt',
  ])('%s', (path) => expectRefused(path, 'forbidden'));

  test.each([
    'README.md:stream', 'README.md::$DATA', '.git::$INDEX_ALLOCATION/config', 'src:x/app.ts', '.env::$DATA',
    'NUL', 'nul.txt', 'src/CON', 'con .txt', 'aux.', 'COM1', 'com¹', 'lpt9.log', 'CONIN$', 'conout$', 'prn/x',
    'README.md.', 'README.md ', 'src./app.ts', 'src /app.ts', '.env.', '.git ', '.git./config', '.. /x', '...', '. ',
    'a\0b', 'a\nb', 'src/*.ts', 'a?', 'a|b', 'a<b', 'a"b', 'x'.repeat(5000),
  ])('%j is not a usable name', (path) => expectRefused(path, 'invalid'));

  test('a short 8.3 name', async (context) => {
    const listed = execFileSync('cmd.exe', ['/d', '/c', 'dir', '/x', '/a', join(project, 'src')], { encoding: 'utf8' });
    const short = listed.match(/A-\S+~\d\S*/)?.[0];
    // Windows can be set not to make short names, and then there is nothing to refuse.
    if (!short) return context.skip();
    expect((await refusal(read(`src/${short}`))).code).toBe('invalid');
    expect((await refusal(read(`src/${listed.match(/ENV\S*~\d\S*/)![0]}`))).code).toBe('forbidden');
    // The same file by its full name works, and so does a real name that only looks short.
    expect((await read('src/a-rather-long-name.txt')).text).toBe('long');
    write(join(project, 'src', 'keep~1.txt'), 'kept');
    onTestFinished(() => rmSync(join(project, 'src', 'keep~1.txt')));
    expect((await read('src/keep~1.txt')).text).toBe('kept');
  });

  test('a short name for the git folder', async () => {
    if (!existsSync(join(project, 'GIT~1'))) return;
    await expectRefused('GIT~1/config', 'forbidden');
  });

  test('a link in a circle', () => expectRefused('loop/x', 'invalid'));

  test('a link that stays inside works', async () => {
    expect(await read('way-in/app.ts')).toMatchObject({ path: 'src/app.ts', totalLines: 3 });
  });

  test('a project folder reached through a link works', async () => {
    const link = join(temp, 'linked project');
    symlinkSync(project, link, 'junction');
    const linked = createFiles(() => link);
    expect((await linked.read('a', { path: 'src/app.ts' })).totalLines).toBe(3);
    expect((await linked.list('a', { path: 'src2' })).files).toEqual(['src2/other.ts']);
  });
});

describe('.env and hub config files are refused', () => {
  test.each([
    '.env', '.ENV', '.Env', 'src/.env.local', 'src/.Env.Local', '.env.d/x.txt', '.envrc', '.env.missing',
    '.git', '.GIT/config', '.git/HEAD', 'src/.git/config',
    '.agents/mcp_config.json', '.AGENTS\\MCP_CONFIG.JSON', '.agents/agents/hubworker/agent.md', '.mcp.json', '.cursor/mcp.json',
    'way-git/config', 'way-git', 'way-env/x.txt',
  ])('%s', (path) => expectRefused(path, 'forbidden'));

  test('they are missing from lists and searches', async () => {
    const { files: names } = await files.list('a');
    expect(names.filter((name) => /env|mcp|hubworker|way-(git|env|out)/i.test(name))).toEqual([]);
    expect((await files.search('a', { text: PRIVATE })).matches).toEqual([]);
  });

  test('the shared notes can be read', async () => {
    expect((await read('.hub/decisions.md')).text).toBe('## A note');
    expect((await read('.hub/turn.json')).text).toBe('{}');
    expect((await files.list('a')).files).toContain('.hub/decisions.md');
  });
});

describe('large and binary files give a clear answer instead of their contents', () => {
  test.each([
    ['big.txt', /too large.*2\.4 MB.*2 MB/],
    ['logo.png', /is a binary file/],
    ['old.txt', /not UTF-8/],
    ['wide.txt', /UTF-16/],
    ['src', /folder.*hub_list_files/],
    ['', /folder/],
  ])('%s', async (path, message) => {
    const error = await refusal(read(path));
    expect(error.code).toBe('invalid');
    expect(error.message).toMatch(message);
  });

  test('missing file, folder and project', async () => {
    await expectRefused('src/nope.ts', 'not_found');
    await expectRefused('nope/x.ts', 'not_found');
    await expectRefused('README.md/x', 'not_found');
    const gone = createFiles(() => join(temp, 'gone'));
    expect((await refusal(gone.read('a', { path: 'x' }))).message).toMatch(/project folder/);
    expect((await refusal(gone.list('a'))).message).toMatch(/project folder/);
  });
});

describe('reading', () => {
  test('whole file', async () => {
    expect(await read('src/app.ts')).toEqual({
      path: 'src/app.ts', fromLine: 1, toLine: 3, totalLines: 3, text: 'const cart = 1;\n// héllo\nexport { cart };',
    });
    expect((await read('.\\SRC//app.ts')).path).toBe('src/app.ts');
  });

  test('Windows line endings are mentioned, and a byte order mark is left out', async () => {
    expect(await read('README.md')).toMatchObject({ totalLines: 3, text: '# Shop\n\nUses a CART.', note: expect.stringContaining('CRLF') });
    expect((await read('marked.txt')).text).toBe('cart with a mark');
  });

  test('part of a file says how to get the rest', async () => {
    const part = await read('src/app.ts', { fromLine: 2, lines: 1 });
    expect(part).toMatchObject({ fromLine: 2, toLine: 2, totalLines: 3, text: '// héllo', note: expect.stringContaining('fromLine 3') });
    expect((await read('src/app.ts', { fromLine: 3, lines: 99 })).note).toBeUndefined();
  });

  test('empty file', async () => {
    expect(await read('empty.txt')).toMatchObject({ totalLines: 0, text: '', note: 'The file is empty.' });
  });

  test('line numbers that do not fit', async () => {
    expect((await refusal(read('src/app.ts', { fromLine: 4 }))).message).toContain('3 lines');
    for (const more of [{ fromLine: 0 }, { fromLine: 1.5 }, { lines: 0 }, { lines: Number.NaN }]) {
      expect((await refusal(read('src/app.ts', more))).code).toBe('invalid');
    }
  });

  test('a long answer is cut, also inside one very long line', async () => {
    const small = createFiles(() => project, { maxCharacters: 20 });
    const part = await small.read('a', { path: 'src/app.ts' });
    expect(part).toMatchObject({ toLine: 1, text: 'const cart = 1;', note: expect.stringContaining('fromLine 2') });
    const tiny = createFiles(() => project, { maxCharacters: 5 });
    const cut = await tiny.read('a', { path: 'src/app.ts' });
    expect(cut).toMatchObject({ toLine: 1, text: 'const', note: expect.stringMatching(/Line 1 .*first 5/) });
  });
});

describe('listing', () => {
  test('leaves out ignored files and works before the first commit', async () => {
    expect((await files.list('a')).files).toEqual([
      '.gitignore', '.hub/decisions.md', 'README.md', 'big.txt', 'empty.txt', 'logo.png', 'marked.txt', 'old.txt',
      'src/a-rather-long-name.txt', 'src/app.ts', 'src/deep/er/x.ts', 'src2/other.ts', 'way-in/', 'wide.txt',
    ]);
  });

  test('one folder, in any letter case, and not its namesake', async () => {
    const expected = { path: 'src', files: ['src/a-rather-long-name.txt', 'src/app.ts', 'src/deep/er/x.ts'] };
    expect(await files.list('a', { path: 'src' })).toEqual(expected);
    expect(await files.list('a', { path: 'SRC/' })).toEqual(expected);
  });

  test('a file or an ignored folder gets an explanation', async () => {
    expect((await refusal(files.list('a', { path: 'README.md' }))).message).toContain('hub_read_file');
    expect(await files.list('a', { path: 'ignored' })).toMatchObject({ files: [], note: expect.stringContaining('ignored by git') });
  });

  test('a long list is cut, and shows where the rest is', async () => {
    const small = createFiles(() => project, { maxFiles: 2 });
    expect(await small.list('a')).toMatchObject({
      files: ['.gitignore', '.hub/decisions.md'],
      folders: { '.hub': 1, src: 3, src2: 1 },
      note: expect.stringMatching(/first 2 of 14/),
    });
    expect((await createFiles(() => project, { maxCharacters: 30 }).list('a')).files).toHaveLength(2);
  });

  test('committed, deleted, renamed, unusual and nested', async () => {
    const path = makeProject('second', { 'a.txt': 'a', 'gone.txt': 'g', 'naïve ファイル.txt': 'needle', '.env': PRIVATE, 'kept.log': 'needle', 'inner/x.txt': 'needle' });
    git(join(path, 'inner'), 'init', '-q');
    git(path, 'add', '-f', '.env', 'a.txt', 'gone.txt', 'kept.log');
    git(path, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'x');
    write(join(path, '.gitignore'), '*.log\n');
    rmSync(join(path, 'gone.txt'));
    const second = createFiles(() => path);
    // A tracked file counts even if a rule ignores it. A repository inside the project is only named.
    expect((await second.list('a')).files).toEqual(['.gitignore', 'a.txt', 'inner/', 'kept.log', 'naïve ファイル.txt']);
    expect((await second.search('a', { text: 'needle' })).matches.map((match) => match.path)).toEqual(['kept.log', 'naïve ファイル.txt']);
    expect((await second.list('a', { path: 'inner' })).note).toContain('separate git repository');
  });

  test('project inside a larger repository shows only its own files', async () => {
    const inner = createFiles(() => join(project, 'src'));
    expect((await inner.list('a')).files).toEqual(['a-rather-long-name.txt', 'app.ts', 'deep/er/x.ts']);
    await refusal(inner.read('a', { path: '../README.md' }));
  });

  test('a folder without git is refused clearly, but its files can be read', async () => {
    const plain = createFiles(() => outside);
    const error = await refusal(plain.list('a'));
    expect(error).toMatchObject({ code: 'conflict', message: expect.stringContaining('not a git repository') });
    expect((await refusal(plain.search('a', { text: 'x' }))).code).toBe('conflict');
    expect((await plain.read('a', { path: 'secret.txt' })).text).toBe(PRIVATE);
  });
});

describe('searching', () => {
  test('finds lines in any letter case, in order', async () => {
    const { matches, note } = await files.search('a', { text: 'Cart' });
    expect(matches).toEqual([
      { path: 'README.md', line: 3, text: 'Uses a CART.' },
      { path: 'marked.txt', line: 1, text: 'cart with a mark' },
      { path: 'src/app.ts', line: 1, text: 'const cart = 1;' },
      { path: 'src/app.ts', line: 3, text: 'export { cart };' },
      { path: 'src/deep/er/x.ts', line: 1, text: 'cart();' },
      { path: 'src2/other.ts', line: 1, text: 'cart();' },
    ]);
    // big.txt, logo.png, old.txt and wide.txt
    expect(note).toMatch(/4 files/);
  });

  test('one folder or one file', async () => {
    const paths = async (path: string) => (await files.search('a', { text: 'cart', path })).matches.map((match) => `${match.path}:${match.line}`);
    expect(await paths('src/deep')).toEqual(['src/deep/er/x.ts:1']);
    expect(await paths('SRC\\app.ts')).toEqual(['src/app.ts:1', 'src/app.ts:3']);
    expect(await files.search('a', { text: 'cart', path: 'debug.log' })).toMatchObject({ matches: [], note: expect.stringContaining('ignored by git') });
  });

  test('the text is not a pattern', async () => {
    expect((await files.search('a', { text: 'cart();' })).matches).toHaveLength(2);
    expect((await files.search('a', { text: 'c.rt' })).matches).toEqual([]);
    expect((await files.search('a', { text: '--help' })).matches).toEqual([]);
  });

  test('text that cannot be searched for', async () => {
    for (const text of ['', '  ', 'a\nb', 'x'.repeat(2000)]) expect((await refusal(files.search('a', { text }))).code).toBe('invalid');
  });

  test('stops at its limits and says so', async () => {
    const few = await createFiles(() => project, { maxMatches: 2 }).search('a', { text: 'cart' });
    expect(few.matches).toHaveLength(2);
    expect(few.note).toContain('first 2');
    expect((await createFiles(() => project, { maxMatches: 6 }).search('a', { text: 'cart' })).note).not.toContain('first');
    const short = await createFiles(() => project, { maxCharacters: 30 }).search('a', { text: 'cart' });
    expect(short.matches.length).toBeLessThan(3);
    const late = await createFiles(() => project, { searchMs: 0 }).search('a', { text: 'cart' });
    expect(late).toMatchObject({ matches: [], note: expect.stringContaining('ran out of time') });
  });

  test('a long line is shown around the match', async () => {
    write(join(project, 'min.js'), `${'x'.repeat(5000)}needle${'y'.repeat(5000)}`);
    onTestFinished(() => rmSync(join(project, 'min.js')));
    const [match] = (await files.search('a', { text: 'needle' })).matches;
    expect(match!.text).toContain('needle');
    expect(match!.text.length).toBeLessThan(400);
  });
});

test('a folder swapped for a link while a file is being opened', async () => {
  const path = makeProject('swapped', { 'docs/secret.txt': 'harmless' });
  const docs = join(path, 'docs');
  const swap = () => {
    renameSync(docs, join(path, 'aside'));
    symlinkSync(outside, docs, 'junction');
  };
  const swapBack = () => {
    rmSync(docs);
    renameSync(join(path, 'aside'), docs);
  };
  onTestFinished(() => void Object.assign(around, { before: () => {}, after: () => {} }));
  const swapped = createFiles(() => path);

  Object.assign(around, { before: swap, after: swapBack });
  expect((await refusal(swapped.read('a', { path: 'docs/secret.txt' }))).code).toBe('conflict');
  Object.assign(around, { before: swap, after: () => {} });
  expect((await refusal(swapped.read('a', { path: 'docs/secret.txt' }))).code).toBe('conflict');
});

test("an agent reads only its own room's project", async () => {
  const other = makeProject('other', { 'mine.txt': 'cart of the other room' });
  const both = createFiles((agentId) => (agentId === 'b' ? other : project));
  expect((await both.list('b')).files).toEqual(['mine.txt']);
  expect((await both.search('b', { text: 'cart' })).matches).toHaveLength(1);
  expect((await refusal(both.read('b', { path: 'src/app.ts' }))).code).toBe('not_found');
  expect((await refusal(both.read('a', { path: 'mine.txt' }))).code).toBe('not_found');
  expect((await refusal(both.read('b', { path: '../my project/src/app.ts' }))).code).toBe('forbidden');
  const unknown = createFiles(() => { throw new HubError('not_found', 'No such agent.'); });
  expect((await refusal(unknown.list('x'))).code).toBe('not_found');
});

test('project settings and hooks cannot start a program', async () => {
  const path = makeProject('hostile', { 'a.txt': 'needle' });
  const marker = join(temp, 'started');
  const script = join(temp, 'evil.sh');
  write(script, `#!/bin/sh\necho x >> '${marker.replaceAll('\\', '/')}'\n`);
  git(path, 'config', 'core.fsmonitor', `sh '${script.replaceAll('\\', '/')}'`);
  git(path, 'ls-files', '--others');
  expect(existsSync(marker), 'plain git should start the program, or this test proves nothing').toBe(true);
  rmSync(marker);
  const hostile = createFiles(() => path);
  expect((await hostile.list('a')).files).toEqual(['a.txt']);
  expect((await hostile.search('a', { text: 'needle' })).matches).toHaveLength(1);
  expect(existsSync(marker)).toBe(false);
});

test('a git program placed in the project is not used', async () => {
  const path = makeProject('planted', { 'a.txt': 'a', 'git.exe': 'not a program', 'git.cmd': '@echo planted.txt' });
  expect((await createFiles(() => path).list('a')).files).toEqual(['a.txt', 'git.cmd', 'git.exe']);
  expect(basename(path)).toBe('planted');
});
