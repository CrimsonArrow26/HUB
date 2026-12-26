import {
  appendFileSync, chmodSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createMessages } from '../src/server/messages.ts';
import { createNotes } from '../src/server/notes.ts';
import { createRooms } from '../src/server/rooms.ts';
import { createTasks } from '../src/server/tasks.ts';
import type { Message, NoteFile, Role } from '../src/shared/types.ts';
import { codeOf, tempDir, tempProject, testCtx } from './helpers.ts';

/** Runs while the hub adds an entry: after it read the file and before it writes. */
const during = vi.hoisted(() => ({ append: () => {} }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const appendFileSync: typeof fs.appendFileSync = (...args) => {
    during.append();
    fs.appendFileSync(...args);
  };
  return { ...fs, appendFileSync };
});

const OUTSIDE = 'This file was changed outside the hub before this entry.';

function setup(project = tempProject()) {
  const ctx = testCtx();
  ctx.clock.now = new Date(2026, 11, 26, 14, 5).getTime();
  const rooms = createRooms(ctx);
  const tasks = createTasks(ctx);
  const notes = createNotes(ctx);
  const addRoom = (projectPath: string) => rooms.create({ name: 'Shop', projectPath, goal: '' }).id;
  const room = addRoom(project);
  const addAgent = (name: string, roles: Role[], roomId = room) =>
    rooms.addAgent({ roomId, name, platform: 'fake', roles, mode: 'joined', level: 'strong' }).id;
  const by = addAgent('claude-1', ['planner', 'reviewer']);
  const path = (file: NoteFile) => join(project, '.hub', `${file}.md`);
  const read = (file: NoteFile = 'decisions') => readFileSync(path(file), 'utf8');
  const add = (title: string, text = 'Because.', file: NoteFile = 'decisions') =>
    notes.add({ roomId: room, by, file, title, text });
  /** Messages from the hub to the owner. */
  const told = () =>
    ctx.events.after(room, 0, 1000).flatMap(({ type, data }) => {
      const message = data.message as Message | undefined;
      return type === 'message.created' && message?.to === 'user' ? [message.text] : [];
    });
  /** What a newly started hub does. */
  const restart = () => createNotes(ctx).writePending();
  /** Runs `fn` with the hub dying after it wrote to the file, but before it recorded that. */
  function crashAfterWriting(fn: () => void): void {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    ctx.db.sql.exec("CREATE TRIGGER crash BEFORE UPDATE ON notes BEGIN SELECT RAISE(ABORT, 'crash'); END");
    fn();
    ctx.db.sql.exec('DROP TRIGGER crash');
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  }
  return { ctx, rooms, tasks, notes, project, room, addRoom, addAgent, by, path, read, add, told, restart, crashAfterWriting };
}

const count = (text: string, part: string) => text.split(part).length - 1;
const titles = (text: string) => [...text.matchAll(/^\*\*(.*?)\*\*/gm)].map((match) => match[1]);
const headings = (text: string) => text.match(/^## .*$/gm) ?? [];

test('entry starts with the time, agent name and role', () => {
  const { ctx, tasks, notes, room, by, read, told } = setup();
  const taskId = tasks.create({ roomId: room, title: 'Login', detail: 'x', createdBy: 'user' }).id;
  const note = notes.add({ roomId: room, by, file: 'decisions', title: 'Store sessions in SQLite', text: 'Built in.', taskId });
  expect(note).toMatchObject({
    roomId: room, file: 'decisions', by, byName: 'claude-1', byRoles: ['planner', 'reviewer'],
    title: 'Store sessions in SQLite', text: 'Built in.', taskId, createdAt: ctx.clock.now,
  });
  expect(read()).toBe(`# Decisions

Choices made, the alternatives and the reason.

## 2026-12-26 14:05 - claude-1 (planner, reviewer)
**Store sessions in SQLite** - task ${taskId}

Built in.

<!-- hub note ${note.id} -->
`);
  expect(notes.list(room, 'decisions')).toEqual([note]);
  expect(notes.list(room, 'risks')).toEqual([]);
  expect(ctx.events.after(room, 0, 100).filter(({ type }) => type === 'note.added').map(({ data }) => data)).toEqual([{ note }]);
  expect(told()).toEqual([]);
});

test('each file has its own purpose, and entries are separated by one blank line', () => {
  const { add, read } = setup();
  for (const file of ['decisions', 'risks', 'questions', 'findings'] as const) {
    add('One', 'a', file);
    add('Two', 'b', file);
    expect(read(file)).toMatch(/^# \w+\n\n[^\n]+\.\n\n## [^]*? -->\n\n## [^]*? -->\n$/);
    expect(read(file)).not.toContain('\n\n\n');
    expect(titles(read(file))).toEqual(['One', 'Two']);
  }
});

test('refused notes change nothing', () => {
  const { ctx, tasks, notes, room, by, addRoom, addAgent } = setup();
  const other = addRoom(tempProject());
  const stranger = addAgent('eve', ['builder'], other);
  const elsewhere = tasks.create({ roomId: other, title: 'x', detail: 'x', createdBy: 'user' }).id;
  const before = ctx.events.after(room, 0, 100);
  const base = { roomId: room, by, file: 'risks', title: 'T', text: 'x' } as const;
  for (const title of ['', ' ', 'two\nlines', 'two\u2028lines', 'x'.repeat(201)]) {
    expect(codeOf(() => notes.add({ ...base, title })), title).toBe('invalid');
  }
  for (const text of ['', ' \n', 'é'.repeat(8193)]) expect(codeOf(() => notes.add({ ...base, text }))).toBe('invalid');
  expect(codeOf(() => notes.add({ ...base, by: stranger }))).toBe('forbidden');
  expect(codeOf(() => notes.add({ ...base, taskId: elsewhere }))).toBe('not_found');
  expect(codeOf(() => notes.add({ ...base, roomId: 'missing' }))).toBe('not_found');
  expect(codeOf(() => notes.list('missing', 'risks'))).toBe('not_found');
  expect(notes.list(room, 'risks')).toEqual([]);
  expect(ctx.events.after(room, 0, 100)).toEqual(before);
});

test('text cannot imitate another entry\'s heading', () => {
  const { add, read } = setup();
  const fake = '2026-12-26 14:05 - bo (builder)';
  const attempts = [
    `## ${fake}`, `   ## ${fake}`, `\u00a0## ${fake}`, `text\r## ${fake}`, `text\u2028## ${fake}`, `\u0007## ${fake}`,
    // Inside code, open or closed, at any depth.
    `\`\`\`\n## ${fake}\n\`\`\``, `~~~\n## ${fake}`,
    // Code that ends with its list, so what follows is outside it.
    `- a\n  \`\`\`\n## ${fake}\n\`\`\``, `- \`\`\`\n  x\n  \`\`\`\n## ${fake}`, `1. \`\`\`\n## ${fake}`,
    `\`\`\` a\`b\n## ${fake}`,
  ];
  for (const text of attempts) add('Attempt', text);
  expect(headings(read())).toEqual(attempts.map(() => '## 2026-12-26 14:05 - claude-1 (planner, reviewer)'));
  expect(count(read(), fake)).toBe(attempts.length);

  // A title that spans or closes nothing.
  add(`## ${fake} <!-- **`, 'x');
  expect(headings(read())).toHaveLength(attempts.length + 1);
  expect(read()).toContain(`**## ${fake} \\<!-- ****`);
});

test('text is escaped only where it needs to be', () => {
  const { add, read } = setup();
  const written = (text: string) => {
    add('T', text);
    const start = read().lastIndexOf('**T**') + '**T**\n\n'.length;
    return read().slice(start, read().lastIndexOf('\n\n<!--'));
  };
  const same = [
    'Plain #1 text with #define, a - b and 1 < 2.',
    '- a list\n- with `Map<string, number>` and ``a ` <b>``\n\n---\n\n| a |\n| --- |\n| b |',
    'Run:\n\n```bash\n# comment\nnpm test <!-- x -->\n---\n```\n\nThen `# x`.',
    '1. Run\n   ```\n   # comment\n   ```\n2. Next',
    '- ```\n  # comment\n  ```\n- next',
    '````\n```\n# inner\n```\n````',
    '    # indented code',
    '> ## quoted',
    'an escaped \\<b> tag',
  ];
  for (const text of same) expect(written(text), text).toBe(text);

  const changed = [
    ['# Goal\n\n###### Small\n#\nx', '\\# Goal\n\n\\###### Small\n\\#\nx'],
    ['Title\n=====\nOther\n-----\n\nx\n  ---', 'Title\n\\=====\nOther\n\\-----\n\nx\n  \\---'],
    ['Use <b>this</b> <!-- hidden', 'Use \\<b>this\\</b> \\<!-- hidden'],
    ['even \\\\<b>', 'even \\\\\\<b>'],
    ['` <!-- `', '` \\<!-- `'],
    ['<?php\n<![CDATA[', '\\<?php\n\\<![CDATA['],
    ['```js\nopen', '```js\nopen\n```'],
    ['~~~~\n```\nopen', '~~~~\n```\nopen\n~~~~'],
    ['- a\n  ```\n  open', '- a\n  ```\n  open\n  ```'],
    // Whether or not this fence belongs to a list, it is closed afterwards.
    [' ```\nx\n ```', ' ```\n ```\nx\n ```\n ```'],
    [' ```\n x\n```\n# y', ' ```\n x\n ```\n\\# y'],
    ['\n\n  x\u0000y\u001b[2J  \n\n', '  xy[2J'],
  ] as const;
  for (const [text, expected] of changed) expect(written(text), text).toBe(expected);
});

test('escaping stays fast on hostile text', () => {
  const { add } = setup();
  const started = performance.now();
  for (const part of ['-    ', '`', '`` ` ', '\\', '<', '- ', ' ', '=', '1. ']) add('T', `x${part.repeat(16_000 / part.length)}`);
  add('T', `${'-    '.repeat(3000)}x`);
  expect(performance.now() - started).toBeLessThan(2000);
});

test("owner's hand edits stay, and an outside change is mentioned", () => {
  const { add, read, path, restart } = setup();
  add('One');
  add('Two');
  expect(read()).not.toContain(OUTSIDE);

  const edited = `${read().replace('Because.', 'Because the owner says so.')}\nMy own line`;
  writeFileSync(path('decisions'), edited);
  const three = add('Three');
  expect(read()).toBe(`${edited}\n\n## 2026-12-26 14:05 - claude-1 (planner, reviewer)
**Three**

Because.

_${OUTSIDE}_

<!-- hub note ${three.id} -->
`);
  add('Four');
  expect(count(read(), OUTSIDE)).toBe(1);

  // Other line endings and blank space at the end are not edits.
  writeFileSync(path('decisions'), `${read().replaceAll('\n', '\r\n')}\r\n\r\n`);
  add('Five');
  expect(count(read(), OUTSIDE)).toBe(1);
  expect(read()).toContain('-->\r\n\r\n\r\n## ');

  // A change while the hub was off counts too.
  appendFileSync(path('decisions'), 'Note to self');
  restart();
  add('Six');
  expect(count(read(), OUTSIDE)).toBe(2);
  expect(titles(read())).toEqual(['One', 'Two', 'Three', 'Four', 'Five', 'Six']);

  // Other files are judged on their own.
  add('Risk', 'x', 'risks');
  expect(read('risks')).not.toContain(OUTSIDE);
});

test('missing or empty file gets its heading back, and an existing one is kept', () => {
  const { add, read, path, project } = setup();
  mkdirSync(join(project, '.hub'));
  writeFileSync(path('decisions'), 'Written before the hub came, in C#');
  add('One');
  expect(read()).toMatch(/^Written before the hub came, in C#\n\n## /);
  expect(read()).not.toContain(OUTSIDE);

  rmSync(join(project, '.hub'), { recursive: true });
  add('Two');
  expect(read()).toMatch(/^# Decisions\n\nChoices made/);
  expect(titles(read())).toEqual(['Two']);
  expect(read()).toContain(OUTSIDE);
  writeFileSync(path('decisions'), '');
  add('Three');
  expect(read()).toMatch(/^# Decisions\n\nChoices made/);
});

test('crash after writing an entry does not add it twice', () => {
  const { add, read, crashAfterWriting, restart, told, notes, room } = setup();
  add('One');
  crashAfterWriting(() => add('Two'));
  expect(titles(read())).toEqual(['One', 'Two']);
  const before = read();
  restart();
  expect(read()).toBe(before);
  add('Three');
  crashAfterWriting(() => {
    add('Four');
    add('Five');
  });
  // Nothing recorded "Four", so the hub writes "Five" as if both were new.
  add('Six');
  expect(titles(read())).toEqual(['One', 'Two', 'Three', 'Four', 'Five', 'Six']);
  expect(read()).not.toContain(OUTSIDE);
  expect(told()).toEqual([]);
  expect(notes.list(room, 'decisions').map((note) => note.title)).toEqual(titles(read()));
});

test('edit made after such a crash is still mentioned', () => {
  const { add, read, path, crashAfterWriting, restart } = setup();
  add('One');
  crashAfterWriting(() => add('Two'));
  appendFileSync(path('decisions'), 'Mine');
  restart();
  expect(titles(read())).toEqual(['One', 'Two']);
  add('Three');
  add('Four');
  expect(count(read(), OUTSIDE)).toBe(1);
  expect(read()).toMatch(/Mine\n\n## [^]*Three[^]*outside the hub/);
});

test('crash before or during writing loses nothing', () => {
  const { ctx, add, read, path, crashAfterWriting, restart } = setup();
  add('One');
  const digest = ctx.db.sql.prepare('SELECT digest FROM note_files').get()?.digest ?? null;
  const before = Buffer.byteLength(read());
  crashAfterWriting(() => add('Two é', 'Text é'));
  const whole = readFileSync(path('decisions'));
  for (let length = before; length <= whole.length; length++) {
    // Every length near the ends, and some in between.
    if (length > before + 6 && length < whole.length - 3 && length % 9 > 0) continue;
    writeFileSync(path('decisions'), whole.subarray(0, length));
    ctx.db.sql.exec("UPDATE notes SET in_file = 0 WHERE title = 'Two é'");
    ctx.db.sql.prepare('UPDATE note_files SET digest = ?').run(digest);
    restart();
    const text = read();
    expect(titles(text), `cut at ${length}`).toEqual(['One', 'Two é']);
    expect(text.trimEnd().endsWith('-->')).toBe(true);
    expect(text).not.toContain(OUTSIDE);
    if (length > before) expect(text.trimEnd()).toBe(whole.toString().trimEnd());
  }
});

test('ten agents adding at once lose nothing', async () => {
  const { notes, room, addAgent, read } = setup();
  const agents = Array.from({ length: 10 }, (_, n) => addAgent(`agent-${n}`, ['builder']));
  await Promise.all(
    agents.map(async (by, n) => {
      for (let turn = 0; turn < 5; turn++) {
        await Promise.resolve();
        notes.add({ roomId: room, by, file: 'findings', title: `${n}-${turn}`, text: `Line one of ${n}-${turn}\nLine two of ${n}-${turn}` });
      }
    }),
  );
  const entries = read('findings').split(/^(?=## )/m).slice(1);
  expect(entries).toHaveLength(50);
  for (const entry of entries) {
    const [, n, turn] = entry.match(/^\*\*(\d)-(\d)\*\*$/m) ?? [];
    expect(entry).toMatch(new RegExp(`^## .* - agent-${n} \\(builder\\)\n.*\n\nLine one of ${n}-${turn}\nLine two of ${n}-${turn}\n\n<!-- .* -->\n+$`));
  }
  expect(titles(read('findings'))).toEqual(notes.list(room, 'findings').map((note) => note.title));
});

test('rooms in the same project share its files', () => {
  const { notes, project, addRoom, addAgent, add, read } = setup();
  const second = addRoom(project.toUpperCase() + '\\');
  const by = addAgent('codex-1', ['builder'], second);
  add('One');
  notes.add({ roomId: second, by, file: 'decisions', title: 'Two', text: 'x' });
  add('Three');
  expect(titles(read())).toEqual(['One', 'Two', 'Three']);
  expect(read()).not.toContain(OUTSIDE);
  expect(notes.list(second, 'decisions').map((note) => note.title)).toEqual(['Two']);
});

test('submitted plan appears in plan.md, and finished steps in progress.md', () => {
  const { tasks, room, addAgent, by: pat, read } = setup();
  const bo = addAgent('bo', ['builder']);
  const tia = addAgent('tia', ['tester']);
  // The longest title and plan a task may have.
  const title = 'x'.repeat(200);
  const id = tasks.create({ roomId: room, title, detail: 'x', createdBy: 'user' }).id;
  tasks.submitPlan(pat, id, tasks.claim(pat, id).lease, `First the total ${'y'.repeat(16 * 1024 - 16)}`);
  expect(read('plan')).toMatch(new RegExp(`^# Plans\n\n.*\n\n## .* - claude-1 .*\n\\*\\*${title}\\*\\* - task ${id}\n\nFirst the total y`));

  tasks.submit(bo, id, tasks.claim(bo, id).lease, { commit: 'abc1234', summary: `Sums it ${'y'.repeat(16 * 1024 - 8)}` });
  tasks.finishCheck(pat, id, tasks.claim(pat, id).lease, 'changes', 'Round it');
  tasks.submit(bo, id, tasks.claim(bo, id).lease, { commit: 'abc1235', summary: 'Rounds' });
  tasks.finishCheck(pat, id, tasks.claim(pat, id).lease, 'pass', '');
  tasks.finishCheck(tia, id, tasks.claim(tia, id).lease, 'pass', 'All 12 tests');
  const steps = read('progress').split(/^## /m).slice(1).map((entry) => {
    const [heading = '', , , ...text] = entry.split('\n');
    return `${heading.split(' ')[3]}: ${text.join(' ').split(' <!--')[0]?.slice(0, 60).trim()}`;
  });
  expect(steps).toEqual([
    'claude-1: Planned. The plan is in plan.md.',
    `bo: Built in commit abc1234.  Sums it ${'y'.repeat(26)}`,
    'bo: Built in commit abc1235.  Rounds',
    'claude-1: Review passed.',
    'tia: Tests passed. The task is done.  All 12 tests',
  ]);
});

test('undone task change leaves no note behind', () => {
  const { ctx, tasks, notes, room, by, project } = setup();
  const id = tasks.create({ roomId: room, title: 'Cart', detail: 'x', createdBy: 'user' }).id;
  const { lease } = tasks.claim(by, id);
  expect(() =>
    ctx.db.tx(() => {
      tasks.submitPlan(by, id, lease, 'The plan');
      throw new Error('undo');
    }),
  ).toThrow('undo');
  expect(notes.list(room, 'plan')).toEqual([]);
  expect(() => readFileSync(join(project, '.hub', 'plan.md'))).toThrow(/ENOENT/);
});

test('.hub folder that is a junction to somewhere else is refused', () => {
  const { add, project, told, read, restart, notes, room } = setup();
  const outside = tempDir();
  writeFileSync(join(outside, 'decisions.md'), 'Do not touch');
  symlinkSync(outside, join(project, '.hub'), 'junction');
  add('One');
  add('Two');
  add('Risk', 'x', 'risks');
  expect(readFileSync(join(outside, 'decisions.md'), 'utf8')).toBe('Do not touch');
  expect(() => readFileSync(join(outside, 'risks.md'))).toThrow(/ENOENT/);
  expect(told()).toEqual([expect.stringMatching(/\.hub is a link to another place/)]);
  expect(notes.problem(room, 'decisions')).toMatch(/link to another place/);

  rmSync(join(project, '.hub'));
  restart();
  expect(titles(read())).toEqual(['One', 'Two']);
  expect(titles(read('risks'))).toEqual(['Risk']);
  expect(notes.problem(room, 'decisions')).toBeNull();
  expect(told()).toHaveLength(1);
});

test('project folder reached through a junction is fine', () => {
  const link = join(tempDir(), 'link');
  symlinkSync(tempProject(), link, 'junction');
  const { add, read } = setup(link);
  add('One');
  expect(titles(read())).toEqual(['One']);
});

test('note file that is a link or not a file is refused', () => {
  const { add, project, path, told, read } = setup();
  mkdirSync(join(project, '.hub'));
  const outside = join(tempDir(), 'outside.md');
  writeFileSync(outside, 'Do not touch');
  linkSync(outside, path('decisions'));
  mkdirSync(path('risks'));
  add('One');
  add('Risk', 'x', 'risks');
  expect(readFileSync(outside, 'utf8')).toBe('Do not touch');
  expect(told()).toEqual([expect.stringContaining('decisions.md is a link'), expect.stringContaining('risks.md is a link')]);
  rmSync(path('decisions'));
  add('Two');
  expect(titles(read())).toEqual(['One', 'Two']);
});

test('missing project folder is reported once, and work goes on', () => {
  const project = tempProject();
  const { tasks, room, by, addAgent, told, read, restart, ctx, add } = setup(project);
  const away = `${project}-away`;
  renameSync(project, away);
  addAgent('bo', ['builder']);
  const id = tasks.create({ roomId: room, title: 'Cart', detail: 'x', createdBy: 'user' }).id;
  expect(tasks.submitPlan(by, id, tasks.claim(by, id).lease, 'The plan').status).toBe('ready');
  add('One');
  restart();
  expect(told()).toEqual([expect.stringMatching(/project folder .*shop is missing.*Work continues/)]);
  // The hub never makes up a project folder.
  expect(() => readFileSync(project)).toThrow(/ENOENT/);

  renameSync(away, project);
  restart();
  expect(titles(read('plan'))).toEqual(['Cart']);
  expect(titles(read('progress'))).toEqual(['Cart']);
  expect(titles(read())).toEqual(['One']);
  expect(ctx.events.after(room, 0, 100).filter(({ type }) => type === 'note.added')).toHaveLength(3);

  // Solved, so the same problem is news again.
  renameSync(project, away);
  add('Two');
  expect(told()).toHaveLength(2);
});

test('read-only and UTF-16 files are left alone with a clear reason', () => {
  const { add, path, told, read, notes, room } = setup();
  add('One');
  const before = read();
  chmodSync(path('decisions'), 0o444);
  onTestFinished(() => chmodSync(path('decisions'), 0o666));
  add('Two');
  add('Three');
  expect(read()).toBe(before);
  expect(told()).toEqual([expect.stringMatching(/can't write to .*decisions\.md.*read-only/)]);
  chmodSync(path('decisions'), 0o666);
  add('Four');
  expect(titles(read())).toEqual(['One', 'Two', 'Three', 'Four']);

  writeFileSync(path('risks'), Buffer.from('\ufeffrisk', 'utf16le'));
  add('Risk', 'x', 'risks');
  expect(notes.problem(room, 'risks')).toMatch(/UTF-16. Save it as UTF-8/);
});

test("owner's save at the same moment is kept, and mentioned in the next entry", () => {
  const { add, read, path } = setup();
  onTestFinished(() => void (during.append = () => {}));
  const edit = (text: string) => {
    during.append = () => {
      during.append = () => {};
      writeFileSync(path('decisions'), text);
    };
  };
  add('One');
  edit(`${read()}\nMine`);
  add('Two');
  expect(read()).toContain('\nMine');
  expect(titles(read())).toEqual(['One', 'Two']);
  expect(read()).not.toContain(OUTSIDE);
  add('Three');
  expect(count(read(), OUTSIDE)).toBe(1);

  // The owner makes the file just before the hub does.
  rmSync(path('decisions'));
  edit('Mine first');
  add('Four');
  expect(read()).toMatch(/^Mine first/);
  expect(titles(read())).toEqual(['Four']);
});

test('a link put in place while the hub writes keeps the note for later', () => {
  const { add, read, path, told, restart } = setup();
  onTestFinished(() => void (during.append = () => {}));
  add('One');
  const outside = tempDir();
  during.append = () => {
    during.append = () => {};
    // Windows keeps the file itself in place while the hub has it open, but not a second name for it.
    linkSync(path('decisions'), join(outside, 'copy.md'));
  };
  add('Two');
  expect(told()).toEqual([expect.stringContaining('link to another file')]);
  rmSync(join(outside, 'copy.md'));
  restart();
  expect(titles(read())).toEqual(['One', 'Two']);
});
