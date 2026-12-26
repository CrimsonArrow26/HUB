import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE = fileURLToPath(new URL('..', import.meta.url));

/** Differs whenever the hub's own code does, so that a window notices a hub that still runs earlier code. */
export function buildId(source = SOURCE): string {
  const hash = createHash('sha256');
  for (const part of ['server', 'shared']) {
    const files = readdirSync(join(source, part), { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts')).sort();
    for (const file of files) hash.update(`${part}/${file}\0`).update(readFileSync(join(source, part, file))).update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}
