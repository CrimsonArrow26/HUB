import { mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AUTO_MODEL, HubError, levels, type AgentControl, type AgentMode } from '../shared/types.ts';
import { createAcpAdapter, type AcpAdapter } from './adapters/acp.ts';
import { createAntigravityAdapter } from './adapters/antigravity.ts';
import { createClaudeAdapter } from './adapters/claude.ts';
import { createCodexAdapter } from './adapters/codex.ts';
import type { Env } from './adapters/process.ts';
import type { AgentAdapter } from './adapters/types.ts';
import { createApprovals, type Approvals } from './approvals.ts';
import type { Auth } from './auth.ts';
import { CHECK_TOOLS, createChecks } from './check.ts';
import { loadDefinitions, type AgentDefinition } from './definitions.ts';
import { createFiles, type Files } from './files.ts';
import { createFolder, type Folder } from './folder.ts';
import { hubTools } from './mcp.ts';
import { createJoins, type Joins } from './join.ts';
import { createRooms, type Ctx, type ModelSettings } from './rooms.ts';
import { nextTurn } from './router.ts';
import { createScheduler, type Readiness, type Scheduler } from './scheduler.ts';
import { createTerminal, type Terminal } from './terminal.ts';
import { createUsage, type Adapters, type UsageStore } from './usage.ts';

/** One kind of agent, as the interfaces show it. */
export type Product = {
  id: string;
  name: string;
  /** The hub can start it. Otherwise only sessions the owner opens can join. */
  isStarted: boolean;
  isInstalled: boolean;
  models: AgentDefinition['models'];
  notice: string | null;
  signIn: string | null;
  control: AgentControl;
  isBeingChecked: boolean;
  /** Why the last check could not be done, since the hub started. */
  checkProblem: string | null;
};

export type Products = {
  list(): Promise<Product[]>;
  /** Starts a check, which takes minutes. `list` shows its result. */
  check(id: string, model?: string): void;
  /** Accepts that a product keeps its own permissions. `seen` is what the owner was looking at. */
  confirm(id: string, seen: string): Promise<AgentControl>;
  /** Whether the hub knows models of this product to choose from. */
  choosesModel(id: string): boolean;
  /** Adds the level that suits the model, unless one is given. */
  settle(id: string, mode: AgentMode, settings: ModelSettings): ModelSettings;
  /** Agent definition files that could not be used. */
  problems: { file: string; message: string }[];
};

export type Services = {
  terminal: Terminal;
  folder: Folder;
  approvals: Approvals;
  files: Files;
  usage: UsageStore;
  scheduler: Scheduler;
  products: Products;
  joins: Joins;
  /** Ends agents and commands. Call it before the server and the database close. */
  close(): Promise<void>;
};

export type ServiceOptions = {
  dataDir: string;
  /** The hub's own environment. */
  env: Env;
  codexPath?: string;
  hubUrl(): string;
  /** Instead of the products on this PC. For tests. */
  adapters?: Adapters;
  /** Instead of the project folder and git. For tests. */
  folder?: Folder;
};

/** For agents that can't use MCP over HTTP. */
const LOCAL_MCP = { command: process.execPath, args: [fileURLToPath(new URL('../cli/main.ts', import.meta.url)), 'mcp'] };

/** Each room has its own limit. This one only ends a turn if that fails. */
const TURN_TIMEOUT_MS = 2 * 60 * 60 * 1000;

/** The parts that must exist only once in a hub, connected to each other. */
export function createServices(ctx: Ctx & { auth: Auth }, options: ServiceOptions): Services {
  const { db, now, auth } = ctx;
  const { env, hubUrl } = options;
  const rooms = createRooms(ctx);
  const definitions = loadDefinitions(options.dataDir);
  const checks = createChecks({ db, now, env });
  // Not the data folder itself, which holds the owner's token.
  const agentDir = join(options.dataDir, 'agent-data');
  mkdirSync(agentDir, { recursive: true });

  const adapters = options.adapters ?? createAdapters(definitions.list(), { dataDir: agentDir, turnTimeoutMs: TURN_TIMEOUT_MS, env, codexPath: options.codexPath });
  const terminal = createTerminal({ ...ctx, env, secrets: () => [auth.uiToken()] });
  const folder = options.folder ?? createFolder(ctx, {
    env,
    order: nextTurn,
    async stopAgent(agentId) {
      await scheduler.stopTurn(agentId);
      await approvals.stopAgent(agentId);
    },
  });
  const approvals = createApprovals(ctx, { terminal, folder, env, hubTools });
  const usage = createUsage(ctx, adapters);
  const files = createFiles((agentId) => rooms.get(rooms.agent(agentId).roomId).projectPath);

  const scheduler: Scheduler = createScheduler(ctx, {
    adapters, folder, hubUrl,
    models: (platform) => definitions.get(platform)?.models ?? [],
    issueToken: auth.issueAgent,
    mayStart: options.adapters ? undefined : mayStart,
    onPermission: approvals.permission,
    stopCommands: approvals.stopAgent,
    isWaiting(agentId) {
      const { roomId } = rooms.agent(agentId);
      return (
        approvals.pending(roomId).some((approval) => approval.agentId === agentId) ||
        approvals.runs(roomId).some((run) => run.agentId === agentId && run.status === 'running' && !run.background)
      );
    },
  });

  async function mayStart(agent: { platform: string }, adapter: AgentAdapter): Promise<Readiness> {
    const definition = definitions.get(agent.platform);
    if (!definition) return { ok: false, reason: `The hub has no definition for "${agent.platform}".` };
    const decision = checks.mayStart(definition, await adapter.detect());
    return decision.ok ? { ok: true, ownPermissions: decision.label === 'own_permissions' } : { ok: false, reason: decision.reason };
  }

  function definitionOf(id: string): AgentDefinition {
    const definition = definitions.get(id);
    if (!definition) throw new HubError('not_found', `The hub doesn't know an agent called "${id}".`);
    return definition;
  }
  const detect = async (id: string) => (await adapters.get(id)?.detect().catch(() => null)) ?? null;
  const beingChecked = new Set<string>();
  const checkProblems = new Map<string, string>();

  const products: Products = {
    settle(platform, mode, { model, level, ...rest }) {
      const models = mode === 'hub' ? (definitions.get(platform)?.models ?? []) : [];
      const top = levels.findLast((known) => models.some((entry) => entry.auto && entry.level === known));
      if (model === AUTO_MODEL && !top) throw new HubError('invalid', `The hub can't choose models for "${platform}". Name one, or use the product's default.`);
      const suggested = model === AUTO_MODEL ? top : models.find(({ id }) => id === model)?.level;
      return { ...rest, ...(model !== undefined && { model }), ...((level ?? suggested) && { level: level ?? suggested }) };
    },
    choosesModel: (platform) => definitions.get(platform)?.models.some(({ auto }) => auto) ?? false,
    problems: definitions.problems,
    list: () =>
      Promise.all(definitions.list().map(async (definition) => {
        const { id, name, models, notice = null, signIn = null } = definition;
        const installed = await detect(id);
        return {
          id, name, models, notice, signIn, isStarted: adapters.has(id), isInstalled: installed !== null,
          control: checks.control(definition, installed), isBeingChecked: beingChecked.has(id), checkProblem: checkProblems.get(id) ?? null,
        };
      })),
    check(id, model) {
      const definition = definitionOf(id);
      if (!adapters.has(id)) throw new HubError('invalid', `${definition.name} can't be checked, because the hub doesn't start it.`);
      if (beingChecked.has(id)) throw new HubError('conflict', `${definition.name} is already being checked.`);
      beingChecked.add(id);
      checkProblems.delete(id);
      const temporary: AcpAdapter[] = [];
      const createAdapter = (place: { dataDir: string; turnTimeoutMs: number }) => {
        const adapter = createAdapterFor(definition, { ...place, env, codexPath: options.codexPath, tools: CHECK_TOOLS })!;
        if ('close' in adapter) temporary.push(adapter as AcpAdapter);
        return adapter;
      };
      checks.run(definition, { createAdapter, model })
        .catch((error: unknown) => {
          if (!(error instanceof HubError)) console.error(`Checking ${definition.name} failed:`, error);
          checkProblems.set(id, error instanceof Error ? error.message : String(error));
        })
        .finally(async () => {
          await Promise.allSettled(temporary.map((adapter) => adapter.close()));
          beingChecked.delete(id);
        });
    },
    async confirm(id, seen) {
      return checks.confirm(definitionOf(id), await detect(id), seen);
    },
  };

  return {
    terminal, folder, approvals, files, usage, scheduler, products,
    joins: createJoins({ dataDir: options.dataDir, hubUrl, auth }),
    async close() {
      await Promise.allSettled([scheduler.close(), checks.close()]);
      await approvals.close();
      await Promise.allSettled([...adapters.values()].map((adapter) => ('close' in adapter ? (adapter as AcpAdapter).close() : undefined)));
    },
  };
}

type Place = { dataDir: string; turnTimeoutMs: number; env: Env; codexPath?: string; tools?: readonly string[] };

function createAdapters(all: AgentDefinition[], place: Place): Adapters {
  return new Map(all.flatMap((definition) => {
    const adapter = createAdapterFor(definition, place);
    return adapter ? [[definition.id, adapter] as const] : [];
  }));
}

/** Null for agents that only join from a session the owner opened. */
function createAdapterFor(definition: AgentDefinition, { dataDir, turnTimeoutMs, env, codexPath, tools = hubTools }: Place): AgentAdapter | null {
  if (definition.connect === 'acp') return createAcpAdapter({ definition, env, turnTimeoutMs, localMcp: LOCAL_MCP });
  if (definition.connect !== 'native') return null;
  const { id, command } = definition;
  const path = command !== undefined && isAbsolute(command) ? command : undefined;
  if (id === 'claude') return createClaudeAdapter({ dataDir, path, env, turnTimeoutMs, hubTools: tools });
  if (id === 'antigravity') return createAntigravityAdapter({ dataDir, path, env, turnTimeoutMs, hubTools: tools });
  if (id === 'codex') return createCodexAdapter({ path: codexPath ?? path, env, turnTimeoutMs, hubTools: [...tools] });
  return null;
}
