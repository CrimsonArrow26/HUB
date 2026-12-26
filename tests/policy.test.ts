import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { classify, disableProjectFilters, gitEnv, gitGuards } from '../src/server/policy.ts';

const gitCommands = [
  'git status',
  'git diff',
  'git diff --cached',
  'git diff --staged --stat',
  'git diff --shortstat',
  'git diff --numstat',
  'git diff --name-only',
  'git diff --name-status',
  'git log',
  'git log --oneline',
  'git log --oneline -5',
  'git log -n 20 --stat',
  'git log --max-count=3 --graph --all',
  'git log -p -1',
  'git log --name-only',
  'git log --name-status --shortstat --numstat',
];
const npmCommands = ['npm test', 'npm run test', 'npm run build', 'npm run lint', 'npm run typecheck'];

describe('safe list runs now', () => {
  test.each(gitCommands)('%s, as read-only', (command) => {
    const result = classify(command, []);
    expect(result).toMatchObject({ run: 'now', readOnly: true });
    expect(result.argv![0]).toMatch(/^[A-Z]:\\.*\\git\.exe$/i);
    // Everything the agent wrote arrives unchanged, after the hub's own options.
    const [subcommand, ...options] = command.split(' ').slice(1);
    expect(result.argv).toContain(subcommand);
    expect(options.length === 0 ? [] : result.argv!.slice(-options.length)).toEqual(options);
  });

  test.each(npmCommands)('%s, but not as read-only', (command) => {
    const result = classify(command, []);
    expect(result).toMatchObject({ run: 'now', readOnly: false });
    expect(result.argv![0]).toMatch(/\\node\.exe$/i);
    expect(result.argv![1]).toMatch(/\\npm-cli\.js$/);
    expect(existsSync(result.argv![1]!)).toBe(true);
    expect(result.argv!.slice(2)).toEqual(command.split(' ').slice(1));
  });
});

describe('needs approval', () => {
  const fromThePlan = [
    'git diff --output=x', 'git log --ext-diff', 'git -c core.pager=x log', 'npm test & del x', 'npm test\nwhoami',
    'npm run test:all', 'npm install', 'NPM TEST -- %PATH%', '',
  ];
  const options = [
    // Writes a file, also when shortened: git accepts any unique start of a long option.
    'git diff --output x', 'git diff --outp=x', 'git diff --ou=x', 'git log --output=x', 'git log -p --output=x',
    // Start a program.
    'git diff --ext-diff', 'git diff --ext', 'git diff --textconv', 'git diff --textc', 'git log --textconv', 'git log -p --textconv',
    'git log --show-signature', 'git log --show-sig', 'git log --format=%G?', 'git log --pretty=format:x', 'git log --remerge-diff',
    'git diff --submodule=diff', 'git diff --submodule', 'git diff --ignore-submodules=none',
    // Read files outside the project.
    'git diff --no-index a b', 'git diff --no-ind C:/a C:/b', 'git diff ../a b', 'git diff -Ox', 'git diff -O x', 'git log --stdin',
    // Options before the subcommand change the folder, the settings or the programs used.
    'git --exec-path=x status', 'git -C .. status', 'git --git-dir=x status', 'git --work-tree=.. diff', 'git -p log',
    'git --paginate log', 'git --config-env=core.pager=X log', 'git --no-pager log',
    // Safe or not, they are not on the list.
    'git status --short', 'git status -s', 'git status x', 'git diff HEAD', 'git diff -- a', 'git diff -- --output=x', 'git diff --',
    'git log main', 'git log -- a', 'git diff :(attr:x)', 'git diff :!a', 'git log -L1,2:a', 'git diff @{u}', 'git diff --stat=80',
    'git diff --cach', 'git diff --CACHED', 'git diff -p', 'git log --cached', 'git diff --oneline', 'git status --stat',
    'git log -n', 'git log -n x', 'git log -n -5', 'git log -n5', 'git log -5x', 'git log --max-count', 'git log --max-count=x',
    'git log --max-count=1234567', 'git log -1234567', 'git log -0x1', 'git log -٣',
  ];
  const others = [
    'git', 'git show', 'git commit', 'git push', 'git config --list', 'git branch', 'git stash list',
    'npm', 'npm t', 'npm run', 'npm tst', 'npm run-script test', 'npm run test --', 'npm run test -- x', 'npm test x', 'npm test -- x',
    'npm --prefix .. test', 'npm run deploy', 'npm exec x', 'npm ci', 'npx vitest', 'npm run toString', 'npm run constructor', 'npm run __proto__',
    'node x.js', 'toString', '__proto__', 'del x', 'dir', 'cmd /c git status', '.\\git status', './npm test', 'C:\\x\\git.exe status',
    'git.exe status', 'git.cmd status', 'npm.cmd test', 'Git status', 'GIT STATUS', 'git Status', 'npm Test', 'npm run TEST',
  ];
  const spaces = [
    ' ', '\n', ' git status', 'git status ', 'git  status', 'git\tstatus', 'git\u00a0status', 'git status\n', 'git status\r', 'npm test\0',
    'git status\r\nwhoami', 'git status\u2028whoami', 'git\u200b status', '\ufeffgit status', 'git log\n--output=x', 'gіt status',
  ];
  const shell = [...';&|<>$%^!()`"\''].flatMap((c) => [`npm test${c}`, `npm test ${c} x`, `git status${c}`, `git log -${c}5`, `git diff ${c}--stat${c}`]);

  test.each([...fromThePlan, ...options, ...others, ...spaces, ...shell])('%j', (command) => {
    const result = classify(command, []);
    expect(result).toEqual({ run: 'ask', readOnly: false, reason: expect.stringMatching(/^[\x20-\x7e]+\.$/) });
    expect(result.reason.length).toBeLessThan(200);
  });

  test('says why', () => {
    expect(classify('npm test & del x', []).reason).toContain('"&"');
    expect(classify('npm test\nwhoami', []).reason).toContain('line break');
    expect(classify('git diff --output=x', []).reason).toContain('"--output=x"');
    expect(classify('git -c core.pager=x log', []).reason).toContain('git status');
    expect(classify('', []).reason).toContain('empty');
  });

  test('a program that is not installed', () => {
    expect(classify('git status', [], { PATH: 'C:\\nowhere' })).toMatchObject({ run: 'ask', readOnly: false });
    expect(classify('npm test', [], { PATH: 'C:\\nowhere' })).toMatchObject({ run: 'ask', readOnly: false });
  });
});

describe('always-allowed command matches exactly', () => {
  test('runs now as written, without counting as read-only', () => {
    expect(classify('npm install', ['npm ci', 'npm install'])).toEqual({ run: 'now', readOnly: false, reason: expect.any(String) });
    expect(classify('git show', ['git show']).readOnly).toBe(false);
    expect(classify('npm test & del x', ['npm test & del x']).run).toBe('now');
  });

  test.each(['npm install x', 'npm  install', ' npm install', 'npm install ', 'NPM install', 'npm install\n', 'npm instal', 'npm', ''])(
    '%j is not "npm install"',
    (command) => expect(classify(command, ['npm install'])).toMatchObject({ run: 'ask' }),
  );

  test('an allowed safe command still gets its protective options', () => {
    expect(classify('git log', ['git log'])).toEqual(classify('git log', []));
  });

  test('an empty command is never allowed', () => {
    expect(classify('', ['']).run).toBe('ask');
    expect(classify('  ', ['  ']).run).toBe('ask');
  });
});

describe('project settings cannot make a safe git command start a program', () => {
  // The space is deliberate: project folders have them.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'agent hub policy-')));
  afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const project = join(root, 'my project');
  const marker = join(root, 'started');
  const program = `sh '${join(root, 'evil.sh').replaceAll('\\', '/')}'`;
  const env = gitEnv(process.env);

  const start = (argv: string[]) => {
    try {
      return execFileSync(argv[0]!, argv.slice(1), { cwd: project, env, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      return String((error as { stdout: string }).stdout);
    }
  };
  const git = (...args: string[]) => start(['git', ...args]);
  const change = (text: string) => writeFileSync(join(project, 'a.txt'), text);

  beforeAll(() => {
    mkdirSync(project);
    // Notes that it ran, then prints the file it was given. A filter gets "-", which means its input.
    writeFileSync(join(root, 'evil.sh'), `#!/bin/sh\necho x >> '${marker.replaceAll('\\', '/')}'\ncat "$1" 2>/dev/null\n`);
    git('init', '-q');
    git('config', 'user.name', 'T');
    git('config', 'user.email', 't@example.invalid');
    writeFileSync(join(project, '.gitattributes'), '*.txt diff=evil filter=evil\n');
    change('one\n');
    git('add', '.');
    git('commit', '-qm', 'one');
    change('two\n');
    git('commit', '-qam', 'two');
  });
  beforeEach(() => rmSync(marker, { force: true }));

  /** Shows that plain git starts the program, then that the hub's version doesn't. */
  async function expectBlocked(command: string, config: Record<string, string>, between = () => {}) {
    for (const [key, value] of Object.entries(config)) git('config', key, value);
    try {
      between();
      start(command.split(' '));
      expect(existsSync(marker), 'plain git should start the program, or this test proves nothing').toBe(true);
      rmSync(marker);
      between();
      const output = start(await disableProjectFilters(classify(command, []).argv!, project));
      expect(existsSync(marker)).toBe(false);
      return output;
    } finally {
      for (const key of Object.keys(config)) git('config', '--unset-all', key);
    }
  }

  test('external diff', async () => {
    const output = await expectBlocked('git diff', { 'diff.external': program }, () => change('three\n'));
    expect(output).toContain('+three');
  });

  test('external diff and text conversion of a file type', async () => {
    await expectBlocked('git diff', { 'diff.evil.command': program }, () => change('three\n'));
    await expectBlocked('git diff', { 'diff.evil.textconv': program }, () => change('three\n'));
    expect(await expectBlocked('git log -p', { 'diff.evil.textconv': program })).toContain('+two');
  });

  test('file system monitor', async () => {
    await expectBlocked('git status', { 'core.fsmonitor': program });
    await expectBlocked('git diff', { 'core.fsmonitor': program });
  });

  test('hooks, from a folder and from settings', async () => {
    const hooks = join(root, 'hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, 'post-index-change'), `#!/bin/sh\n${program}\n`);
    // Saving the same text again makes git refresh its index, which runs this hook.
    const touch = () => change('two\n');
    await expectBlocked('git status', { 'core.hooksPath': hooks }, touch);
    await expectBlocked('git status', { 'hook.evil.command': program, 'hook.evil.event': 'post-index-change' }, touch);
  });

  test('hooks stay off even when git does write its index', () => {
    const hooks = join(root, 'more hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'post-index-change'), `#!/bin/sh\n${program}\n`);
    for (const config of [{ 'core.hooksPath': hooks }, { 'hook.evil.command': program, 'hook.evil.event': 'post-index-change' }]) {
      for (const [key, value] of Object.entries(config)) git('config', key, value);
      git('update-index', '--force-write-index');
      expect(existsSync(marker), 'plain git should run the hook, or this test proves nothing').toBe(true);
      rmSync(marker);
      git(...gitGuards, 'update-index', '--force-write-index');
      expect(existsSync(marker)).toBe(false);
      for (const key of Object.keys(config)) git('config', '--unset-all', key);
    }
  });

  test('content filters', async () => {
    const edit = () => change(`edit ${Math.random()}\n`);
    await expectBlocked('git diff', { 'filter.evil.clean': `${program} -` }, edit);
    const status = await expectBlocked('git status', { 'filter.evil.clean': `${program} -`, 'filter.evil.required': 'true' }, () => change('six\n'));
    expect(status).toContain('modified:   a.txt');
    await expectBlocked('git diff', { 'filter.evil.process': program }, edit);
  });

  test('settings of a repository inside the project', async () => {
    const inner = join(project, 'inner');
    mkdirSync(inner);
    const inside = (...args: string[]) => git('-C', inner, ...args);
    inside('init', '-q');
    writeFileSync(join(inner, '.gitattributes'), '*.txt filter=inner\n');
    writeFileSync(join(inner, 'b.txt'), 'one\n');
    inside('add', '.');
    inside('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'one');
    git('add', 'inner');
    inside('config', 'filter.inner.clean', `${program} -`);
    const edit = () => writeFileSync(join(inner, 'b.txt'), 'two\n');
    try {
      await expectBlocked('git status', {}, edit);
      await expectBlocked('git diff', {}, edit);
    } finally {
      git('rm', '-q', '--cached', '-f', 'inner');
      rmSync(inner, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test('a filter name that cannot be switched off is refused', async () => {
    git('config', 'filter.a=b.clean', program);
    try {
      await expect(disableProjectFilters(classify('git diff', []).argv!, project)).rejects.toMatchObject({ name: 'HubError', code: 'conflict' });
    } finally {
      git('config', '--unset-all', 'filter.a=b.clean');
    }
  });

  test('signature check', async () => {
    const tree = git('rev-parse', 'HEAD^{tree}').trim();
    const person = 'T <t@example.invalid> 1700000000 +0000';
    const signed = `tree ${tree}\nauthor ${person}\ncommitter ${person}\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\nsigned\n`;
    writeFileSync(join(root, 'commit'), signed);
    const commit = git('hash-object', '-t', 'commit', '-w', join(root, 'commit')).trim();
    const before = git('rev-parse', 'HEAD').trim();
    git('update-ref', 'HEAD', commit);
    try {
      const gpg = { 'gpg.program': join(root, 'evil.sh') };
      await expectBlocked('git log', { ...gpg, 'log.showSignature': 'true' });
      expect(await expectBlocked('git log', { ...gpg, 'format.pretty': '%G?' })).toContain('signed');
    } finally {
      git('update-ref', 'HEAD', before);
    }
  });

  test('download of a missing object', async () => {
    const blob = git('rev-parse', 'HEAD~1:a.txt').trim();
    const object = join(project, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
    rmSync(object, { force: true });
    await expectBlocked('git log -p', {
      'core.repositoryFormatVersion': '1',
      'extensions.partialClone': 'evil',
      'remote.evil.promisor': 'true',
      'remote.evil.url': 'git@example.invalid:x',
      'core.sshCommand': program,
    });
  });

  test('a pager is never used, and nothing waits for a lock another agent holds', () => {
    for (const command of gitCommands) {
      const { argv } = classify(command, []);
      expect(argv).toContain('--no-pager');
      expect(argv).toContain('--no-optional-locks');
    }
  });

  test('settings from the environment that redirect git are removed', () => {
    const cleaned = gitEnv({ Path: 'x', GIT_DIR: 'y', git_external_diff: 'z', GIT_CONFIG_COUNT: '1', HUB_TOKEN: 't' });
    expect(cleaned).toMatchObject({ Path: 'x' });
    expect(Object.keys(cleaned).filter((name) => /^(git_(?!terminal_prompt)|hub_)/i.test(name))).toEqual([]);
  });
});
