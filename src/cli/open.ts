import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { systemProgram } from '../server/adapters/process.ts';

/** In the owner's browser, or in a window of its own without tabs and an address bar. */
export function openLink(url: string, asWindow = false): void {
  const edge = asWindow ? findEdge() : undefined;
  // Not through cmd, which would read the "&" in the address.
  // With its full path, because Windows looks for a bare name in the project folder first.
  const [program, args] = edge ? [edge, [`--app=${url}`]] : [systemProgram('rundll32.exe'), ['url.dll,FileProtocolHandler', url]];
  spawn(program, args, { detached: true, stdio: 'ignore', windowsHide: !edge, cwd: systemProgram('') }).on('error', () => {}).unref();
}

/** Edge comes with Windows. Without it, the page opens in the browser. */
function findEdge(): string | undefined {
  return [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]
    .filter((folder) => folder !== undefined && folder !== '')
    .map((folder) => join(folder!, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    .find((path) => existsSync(path));
}
