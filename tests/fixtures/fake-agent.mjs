// Stands in for an agent's program. The first argument picks what it does.
import { spawn } from 'node:child_process';

const [mode, ...rest] = process.argv.slice(2);
const pause = () => new Promise((resolve) => setTimeout(resolve, 60));
const stayAlive = () => setTimeout(() => {}, 30_000);

const modes = {
  /** Prints its arguments, folder and Node flags. */
  args() {
    console.log(JSON.stringify({ args: rest, cwd: process.cwd(), flags: process.execArgv }));
  },
  /** Writes each base64 argument separately, with a gap so each arrives as its own chunk. */
  async chunks() {
    const [stream, ...parts] = rest;
    for (const part of parts) {
      process[stream].write(Buffer.from(part, 'base64'));
      await pause();
    }
  },
  /** Repeats a character, then writes a base64 ending. */
  flood() {
    const [stream, count, ending] = rest;
    process[stream].write('x'.repeat(Number(count)) + Buffer.from(ending, 'base64').toString());
  },
  async stdin() {
    let text = '';
    for await (const chunk of process.stdin.setEncoding('utf8')) text += chunk;
    console.log(JSON.stringify({ length: text.length, end: text.slice(-5) }));
  },
  exit() {
    process.exit(Number(rest[0]));
  },
  /** Starts a child, then both wait. Without `detached`, Windows ends a Node child with its parent. */
  tree() {
    const options = { stdio: 'ignore', detached: true, windowsHide: true };
    const child = spawn(process.execPath, [process.argv[1], 'wait'], options);
    console.log(JSON.stringify({ pid: process.pid, childPid: child.pid }));
    stayAlive();
  },
  /** Exits while a child still holds its output open. */
  orphan() {
    const options = { stdio: 'inherit', detached: true, windowsHide: true };
    const child = spawn(process.execPath, [process.argv[1], 'wait'], options);
    process.stdout.write(JSON.stringify({ childPid: child.pid }), () => process.exit(0));
  },
  wait: stayAlive,
};

await modes[mode]();
