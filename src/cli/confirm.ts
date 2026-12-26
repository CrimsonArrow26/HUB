import { createInterface } from 'node:readline/promises';

/** Asks in the terminal. Anything but a yes is a no. */
export async function confirm(question: string): Promise<boolean> {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    // Without the second one, Ctrl+C or a closed terminal would leave the question open forever.
    const answer = await Promise.race([input.question(question), new Promise<string>((done) => input.once('close', () => done('')))]);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    input.close();
  }
}
