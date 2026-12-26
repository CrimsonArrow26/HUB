import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { CALL_TIMEOUT_MS, connectionProblem, connectMcp, readSession } from './connection.ts';

type Input = {
  /** What follows the command name. */
  words: string[];
  options: Record<string, string | boolean | undefined>;
  /** The words from `from` on, or else the text from --file or standard input. */
  text(from: number): string;
};
type Command = { tool: string; usage: string; about: string; input(input: Input): Record<string, unknown> };

const number = (value: unknown): number | undefined => (value === undefined ? undefined : Number(value));

const commands: Record<string, Command> = {
  room: { tool: 'hub_get_room', usage: 'room', about: 'Shows the goal, agents, tasks, your task and what to do next', input: () => ({}) },
  inbox: {
    tool: 'hub_check_inbox', usage: 'inbox [--wait <seconds>] [--ack <number>]', about: 'Shows unread messages, waiting up to 45 seconds for one',
    input: ({ options }) => ({ waitSeconds: number(options.wait), ackThrough: number(options.ack) }),
  },
  send: { tool: 'hub_send_message', usage: 'send <name|user|all> <text>', about: 'Sends a message', input: ({ words, options, text }) => ({ to: words[0], text: text(1), taskId: options.task }) },
  create: {
    tool: 'hub_create_task', usage: 'create <title> <detail>', about: 'Adds a task for the planner',
    input: ({ words, options, text }) => ({ title: words[0], detail: text(1), size: options.size }),
  },
  claim: { tool: 'hub_claim_task', usage: 'claim <task>', about: 'Starts work on a task offered to you', input: ({ words }) => ({ taskId: words[0] }) },
  plan: {
    tool: 'hub_submit_plan', usage: 'plan <task> --lease <number> --size <light|standard|major> <plan>', about: 'Hands your plan to a builder',
    input: ({ words, options, text }) => ({ taskId: words[0], lease: number(options.lease), size: options.size, plan: text(1) }),
  },
  ask: { tool: 'hub_ask_helper', usage: 'ask <question>', about: 'Asks a lighter agent to look something up', input: ({ options, text }) => ({ question: text(0), taskId: options.task }) },
  submit: {
    tool: 'hub_submit_work', usage: 'submit <task> --lease <number> <summary>', about: 'Hands finished work to a reviewer. The hub commits it',
    input: ({ words, options, text }) => ({ taskId: words[0], lease: number(options.lease), summary: text(1) }),
  },
  check: {
    tool: 'hub_finish_check', usage: 'check <task> <pass|changes> --lease <number> <notes>', about: 'Ends your review or test',
    input: ({ words, options, text }) => ({ taskId: words[0], verdict: words[1], lease: number(options.lease), notes: text(2) }),
  },
  return: {
    tool: 'hub_return_to_planner', usage: 'return <task> --lease <number> <reason>', about: 'Sends a task back because its plan does not work',
    input: ({ words, options, text }) => ({ taskId: words[0], lease: number(options.lease), reason: text(1) }),
  },
  block: {
    tool: 'hub_block_task', usage: 'block <task> --lease <number> <reason>', about: 'Stops a task that needs the user',
    input: ({ words, options, text }) => ({ taskId: words[0], lease: number(options.lease), reason: text(1) }),
  },
  hook: {
    tool: 'hub_propose_hook', usage: 'hook <task> <path> --lease <number> <content>', about: 'Asks the user to put a hook or tool setting in place',
    input: ({ words, options, text }) => ({ taskId: words[0], lease: number(options.lease), path: words[1], content: text(2) }),
  },
  note: {
    tool: 'hub_add_note', usage: 'note <decisions|risks|questions|findings> <title> <text>', about: 'Adds to the notes all agents share',
    input: ({ words, options, text }) => ({ file: words[0], title: words[1], text: text(2), taskId: options.task }),
  },
  files: { tool: 'hub_list_files', usage: 'files [folder]', about: 'Lists project files', input: ({ words }) => ({ path: words[0] }) },
  read: {
    tool: 'hub_read_file', usage: 'read <file> [--from <line>]', about: 'Shows a file',
    input: ({ words, options }) => ({ path: words[0], fromLine: number(options.from) }),
  },
  search: { tool: 'hub_search_files', usage: 'search <text> [folder]', about: 'Finds lines with a text', input: ({ words }) => ({ text: words[0], path: words[1] }) },
  diff: { tool: 'hub_read_diff', usage: 'diff <task>', about: 'Shows what was changed for a task', input: ({ words }) => ({ taskId: words[0] }) },
  run: {
    tool: 'hub_run_command', usage: 'run [--background] <command>', about: 'Runs a command in the shared terminal, after approval if needed',
    input: ({ options, text }) => ({ command: text(0), background: options.background }),
  },
  output: { tool: 'hub_read_run', usage: 'output <run> [--from <number>]', about: "Shows a command's output", input: ({ words, options }) => ({ runId: words[0], from: number(options.from) }) },
  stop: { tool: 'hub_stop_run', usage: 'stop <run>', about: 'Stops a command you started', input: ({ words }) => ({ runId: words[0] }) },
};

const HELP = `hub agent: the hub's tools as commands, for an agent that can run commands.

${Object.values(commands).map(({ usage, about }) => `  ${usage}\n      ${about}`).join('\n')}

Options:
  --session <file>   Which agent you are. The hub shows this file when the user connects you
  --file <file>      Read the last text from a file. "--file -" reads standard input,
                     which keeps quotes and line breaks as they are
  --task <task>      The task a message, question or note is about
  --json             Print the answer on one line

Start with "room" and do what its "next" list says.`;

export type Output = { out(text: string): void; err(text: string): void; readInput(): string };
const terminal: Output = { out: (text) => console.log(text), err: (text) => console.error(text), readInput: () => readFileSync(0, 'utf8') };

/** Returns the exit code: 0, 1 if the hub refused or can't be reached, 2 if the command was typed wrong. */
export async function runAgentCommand(args: string[], io: Output = terminal, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args, allowPositionals: true,
      options: {
        session: { type: 'string' }, file: { type: 'string' }, json: { type: 'boolean' }, wait: { type: 'string' }, ack: { type: 'string' },
        lease: { type: 'string' }, size: { type: 'string' }, task: { type: 'string' }, from: { type: 'string' },
        background: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    io.err((error as Error).message);
    return 2;
  }
  const { values: options, positionals: [name = 'help', ...words] } = parsed;
  if (name === 'help' || options.help) {
    io.out(HELP);
    return 0;
  }
  const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (!command) {
    io.err(`There is no command "${name}". Run "hub agent help" for the list.`);
    return 2;
  }
  try {
    const text = (from: number) => {
      if (options.file !== undefined) return (options.file === '-' ? io.readInput() : readFileSync(options.file, 'utf8')).replace(/^\uFEFF/, '');
      return words.slice(from).join(' ');
    };
    const input = command.input({ words, options, text });
    const client = await connectMcp(readSession(options.session, env)).catch((error: unknown) => {
      throw new Error(error instanceof Error && /session/i.test(error.message) ? error.message : connectionProblem(error));
    });
    try {
      const result = await client.callTool({ name: command.tool, arguments: input }, undefined, { timeout: CALL_TIMEOUT_MS });
      const answer = (result.content as Array<{ text?: string }>)[0]?.text ?? '';
      if (result.isError) {
        io.err(`${inCommands(answer)}\nUsage: hub agent ${command.usage}`);
        return 1;
      }
      io.out(options.json ? answer : inCommands(JSON.stringify(JSON.parse(answer), null, 2)));
      return 0;
    } finally {
      await client.close();
    }
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/** The hub's answers name its tools. This agent knows them as commands. */
function inCommands(text: string): string {
  return Object.entries(commands).reduce((all, [name, { tool }]) => all.replaceAll(tool, `"hub agent ${name}"`), text)
    .replaceAll('with waitSeconds 45', 'with --wait 45');
}
