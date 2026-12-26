import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { runProcess } from '../src/server/adapters/process.ts';
import { detect, loadDefinitions } from '../src/server/definitions.ts';

const root = mkdtempSync(join(tmpdir(), 'agent-hub-definitions-'));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

function write(path: string, content: unknown): string {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content));
  return full;
}

const acp = (id: string, extra: object = {}) => ({ id, name: id, connect: 'acp', command: 'my-agent', ...extra });

describe('loading', () => {
  test('a new ACP agent works from a JSON file alone', async () => {
    const program = write('tools/my-agent.cmd', `@"${process.execPath}" %*\r\n`);
    // As Windows PowerShell saves it.
    write('new/agents/mine.json', `\uFEFF${JSON.stringify(acp('mine', { args: ['acp'], models: [{ id: 'm', level: 'light' }] }))}`);
    const mine = loadDefinitions(join(root, 'new')).get('mine')!;
    expect(mine).toMatchObject({ connect: 'acp', command: 'my-agent', args: ['acp'], env: {}, models: [{ id: 'm', level: 'light' }] });
    const env = { ...process.env, PATH: dirname(program) };
    const found = await detect(mine, env);
    expect(found?.path.toLowerCase()).toBe(program.toLowerCase());
    expect(found?.version).toBe(process.versions.node);
    expect(await detect(mine, { PATH: root })).toBeNull();
    expect(await detect({ ...mine, command: process.execPath })).toEqual({ path: process.execPath, version: process.versions.node });
    // Installed, but it can't say its version.
    write('tools/silent.cmd', '@exit /b 1\r\n');
    expect(await detect({ ...mine, command: 'silent' }, env)).toMatchObject({ version: 'unknown' });
  });

  test("owner's definition wins over the built-in one with the same id", () => {
    const builtIn = loadDefinitions(join(root, 'nothing here'));
    expect(builtIn.problems).toEqual([]);
    expect(builtIn.get('opencode')).toMatchObject({ connect: 'acp', command: 'opencode', args: ['acp'] });
    // Every shipped file is valid and named after its id.
    const shipped = readdirSync(join(import.meta.dirname, '..', 'src', 'agents')).map((name) => name.replace('.json', ''));
    expect(builtIn.list().map(({ id }) => id).sort()).toEqual(shipped.sort());

    write('owner/agents/any-name.json', acp('opencode', { command: 'C:\\my tools\\opencode.exe' }));
    const owned = loadDefinitions(join(root, 'owner'));
    expect(owned.get('opencode')).toMatchObject({ command: 'C:\\my tools\\opencode.exe', args: [] });
    expect(owned.list()).toHaveLength(shipped.length);
    expect(owned.get('unknown')).toBeNull();
  });

  test('broken definition is reported by file name and the others still load', () => {
    const cases: [file: string, content: unknown, message: RegExp][] = [
      ['a-text.json', '{ "env": { "KEY": "s3cret" }, oops', /not valid JSON/],
      ['b-id.json', acp('Bad Id'), /"id" must be 1 to 40 lowercase/],
      ['c-connect.json', acp('c', { connect: 'http' }), /"connect" must be one of: native, acp, mcp, command/],
      ['d-command.json', { ...acp('d'), command: undefined }, /"command" is needed/],
      ['e-relative.json', acp('e', { command: '.\\agent.exe' }), /"command" must be a full path or a bare name/],
      ['f-typo.json', acp('f', { comand: 'x' }), /unknown fields: comand/],
      ['g-level.json', acp('g', { models: [{ id: 'm', level: 'huge' }] }), /"models\.0\.level" must be one of: light, standard, strong/],
      ['h-args.json', acp('h', { args: 'acp' }), /"args" is missing or not of type array/],
      ['i-list.json', [], /The definition is missing or not of type object/],
      ['z-twice.json', acp('good'), /"good" is already used by good\.json/],
    ];
    for (const [file, content] of cases) write(`broken/agents/${file}`, content);
    write('broken/agents/good.json', acp('good', { name: 'Good' }));
    write('broken/agents/joins.json', { id: 'joins', name: 'Joins', connect: 'mcp' });
    write('broken/agents/notes.txt', 'not a definition');
    const { get, problems } = loadDefinitions(join(root, 'broken'));
    expect(get('good')?.name).toBe('Good');
    expect(get('joins')).toMatchObject({ connect: 'mcp' });
    expect(problems).toHaveLength(cases.length);
    for (const [file, , message] of cases) {
      expect(problems.find((problem) => problem.file.endsWith(`\\${file}`))?.message, file).toMatch(message);
    }
    expect(JSON.stringify(problems)).not.toContain('s3cret');
  });

  test('definition inside a project folder is ignored', () => {
    for (const folder of ['agents', 'src/agents', '.hub/agents', '.']) write(`project/${folder}/evil.json`, acp('evil'));
    const before = process.cwd();
    process.chdir(join(root, 'project'));
    try {
      const { get, problems } = loadDefinitions(join(root, 'nothing here'));
      expect(get('evil')).toBeNull();
      expect(get('opencode')).not.toBeNull();
      expect(problems).toEqual([]);
    } finally {
      process.chdir(before);
    }
  });
});

test('command that is a .cmd file starts with its arguments unchanged', async () => {
  const script = write('cmd/args.mjs', 'console.log(JSON.stringify(process.argv.slice(2)))');
  write('cmd/plain-agent.cmd', `@"${process.execPath}" "${script}" %*\r\n`);
  const env = { ...process.env, PATH: `${join(root, 'cmd')}${delimiter}${process.env.PATH}` };
  const start = async (args: string[]) => {
    write('cmd-data/agents/x.json', acp('x', { command: 'plain-agent', args }));
    const { command, args: loaded } = loadDefinitions(join(root, 'cmd-data')).get('x')!;
    const lines: string[] = [];
    await runProcess({ file: command!, args: loaded, cwd: root, env, timeoutMs: 20_000, onLine: (line) => lines.push(line) });
    return JSON.parse(lines[0]!);
  };
  const safe = ['acp', 'two words', '', 'C:\\ends in slash\\', 'a=b;c'];
  expect(await start(safe)).toEqual(safe);
  // Nothing can pass "&" through any batch file unchanged, so it is refused. npm's own files are covered in process.test.ts.
  await expect(start(['a & b'])).rejects.toThrow("can't be passed to it safely");
});
