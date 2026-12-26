// A program for terminal tests. Usage: node terminal.mjs <mode> [arguments]
import { spawn } from 'node:child_process';

const [mode, ...args] = process.argv.slice(2);
const say = (text) => process.stdout.write(`${text}\n`);

/** Calls `fn` with each key press, without the terminal echoing it. */
function onKey(fn) {
  process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8').on('data', fn);
}

const modes = {
  /** Prints a text and exits with a code. */
  exit: (code, text = '') => {
    process.exitCode = Number(code);
    say(text);
  },
  args: (...rest) => say(`ARGS${JSON.stringify(rest)}`),
  env: () => say(`ENV${JSON.stringify(process.env)}`),
  /** Runs until it is stopped. */
  idle: () => {
    setInterval(() => {}, 1000);
    say(`PID${process.pid};`);
  },
  /** Starts a child that runs until it is stopped, and does the same. */
  tree: () => {
    spawn(process.execPath, [import.meta.filename, 'idle'], { stdio: 'inherit' });
    modes.idle();
  },
  /** Prints a text over and over, then waits for a key and exits with code 3. */
  flood: (text, times) => {
    process.stdout.write(text.repeat(Number(times)));
    onKey(() => process.exit(3));
  },
  lines: (text, times) => {
    for (let i = 0; i < Number(times); i++) say(text);
  },
  /** Prints each piece after a key press, and exits after the last. */
  pieces: (...pieces) => {
    onKey((keys) => {
      // Keys typed quickly can arrive together.
      for (const _ of keys) {
        process.stdout.write(pieces.shift());
        if (pieces.length === 0) process.exit(0);
      }
    });
    say('ready');
  },
  /** Reports key presses. `s` reports the window size and `q` exits. */
  keys: () => {
    onKey((key) => {
      if (key === 'q') process.exit(0);
      say(key === 's' ? `SIZE${process.stdout.getWindowSize().join('x')};` : `KEY${JSON.stringify(key)};`);
    });
    say('ready');
  },
};

modes[mode](...args);
