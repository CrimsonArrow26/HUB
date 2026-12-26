import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { cleanEnv, findProgram, runProcess, type Env } from './adapters/process.ts';
import { levels } from './router.ts';

const text = z.string().refine((value) => !value.includes('\0'), 'must not contain a null character');
const filled = text.refine((value) => value.trim() !== '', 'must not be empty');

const schema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9-]{1,40}$/, 'must be 1 to 40 lowercase letters, digits or hyphens'),
    name: filled.refine((value) => value.length <= 100, 'must have at most 100 characters'),
    connect: z.enum(['native', 'acp', 'mcp', 'command']),
    command: filled
      .refine((value) => isAbsolute(value) || !/[\\/:]/.test(value), 'must be a full path or a bare name, such as "opencode"')
      .optional(),
    args: z.array(text).default([]),
    env: z
      .record(z.string().regex(/^[^=\0]+$/, 'must be a variable name without "="'), text)
      .default({}),
    models: z.array(z.strictObject({ id: filled, level: z.enum(levels), auto: z.boolean().optional() })).default([]),
    notice: filled.optional(),
    signIn: filled.optional(),
  })
  .refine(({ connect, command }) => command !== undefined || (connect !== 'native' && connect !== 'acp'), {
    path: ['command'],
    message: 'is needed, because the hub starts this agent',
  });

/** What the hub knows about one kind of agent. docs/agents.md describes the fields. */
export type AgentDefinition = z.infer<typeof schema>;

export type Definitions = {
  get(id: string): AgentDefinition | null;
  /** Sorted by name. */
  list(): AgentDefinition[];
  /** Files that could not be used, and why, in words for the owner. */
  problems: { file: string; message: string }[];
};

const BUILT_IN = join(import.meta.dirname, '..', 'agents');
const MAX_FILE_BYTES = 256 * 1024;
const VERSION_TIMEOUT_MS = 30_000;

/**
 * Reads the built-in definitions, then the owner's from `<dataDir>/agents`, which win. Nowhere else is
 * searched, so a project can't make the hub start a program.
 */
export function loadDefinitions(dataDir: string): Definitions {
  const problems: Definitions['problems'] = [];
  const all = new Map([...readFolder(BUILT_IN, problems), ...readFolder(join(dataDir, 'agents'), problems)]);
  return {
    get: (id) => all.get(id) ?? null,
    list: () => [...all.values()].sort((a, b) => a.name.localeCompare(b.name)),
    problems,
  };
}

function readFolder(folder: string, problems: Definitions['problems']): Map<string, AgentDefinition> {
  const found = new Map<string, AgentDefinition>();
  const files = new Map<string, string>();
  let names: string[] = [];
  try {
    names = readdirSync(folder);
  } catch (error) {
    // Most owners have no folder of their own.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') problems.push({ file: folder, message: `The folder can't be read (${code}).` });
  }
  for (const name of names.filter((name) => name.toLowerCase().endsWith('.json')).sort()) {
    const file = join(folder, name);
    try {
      const definition = readDefinition(file);
      const earlier = files.get(definition.id);
      if (earlier) throw new Error(`The id "${definition.id}" is already used by ${basename(earlier)}.`);
      files.set(definition.id, file);
      found.set(definition.id, definition);
    } catch (error) {
      problems.push({ file, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return found;
}

function readDefinition(file: string): AgentDefinition {
  let content: string;
  try {
    if (statSync(file).size > MAX_FILE_BYTES) throw new Error('The file is too large for an agent definition.');
    // PowerShell and some editors put a byte order mark first.
    content = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw code ? new Error(`The file can't be read (${code}).`) : error;
  }
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch {
    // Without the parser's own message, which quotes the file, and `env` can hold keys.
    throw new Error('The file is not valid JSON. Look for a missing comma or quote, and write \\ as \\\\ in paths.');
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return parsed.data;
  throw new Error(parsed.error.issues.map(describeIssue).join(' '));
}

function describeIssue(issue: z.core.$ZodIssue): string {
  const where = issue.path.length > 0 ? `"${issue.path.join('.')}"` : 'The definition';
  if (issue.code === 'unrecognized_keys') return `${where} has unknown fields: ${issue.keys.join(', ')}.`;
  if (issue.code === 'invalid_value') return `${where} must be one of: ${issue.values.join(', ')}.`;
  if (issue.code === 'invalid_type') return `${where} is missing or not of type ${issue.expected}.`;
  if (issue.code === 'invalid_key') return `${where} ${issue.issues[0]?.message ?? 'is not a valid name'}.`;
  return `${where} ${issue.message}.`;
}

/**
 * Finds the agent's program and asks for its version, or gives null if it isn't installed. The version
 * is `unknown` if the program is there but doesn't say.
 */
export async function detect(definition: AgentDefinition, env: Env = process.env): Promise<{ path: string; version: string } | null> {
  const { command } = definition;
  if (command === undefined) return null;
  const path = isAbsolute(command) ? (statSync(command, { throwIfNoEntry: false })?.isFile() ? command : null) : findProgram(command, env);
  if (!path) return null;
  let version: string | undefined;
  try {
    const { code } = await runProcess({
      file: path,
      args: ['--version'],
      // Never a project folder, whose files could change what the program does.
      cwd: homedir(),
      env: cleanEnv(env, definition.env),
      timeoutMs: VERSION_TIMEOUT_MS,
      onLine: (line) => void (version ??= line.match(/\d+\.\d+(?:\.\d+)?[\w.+-]*/)?.[0].slice(0, 100)),
    });
    if (code !== 0) version = undefined;
  } catch {
    // Found, but Windows could not start it that way.
  }
  return { path, version: version ?? 'unknown' };
}
