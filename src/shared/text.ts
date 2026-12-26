/**
 * Terminal output as plain text. Codes that move the cursor become the space or line break they stand for,
 * and a line that was erased, such as a progress display, is left out.
 */
export function plainText(text: string): string {
  return text
    .replaceAll('\0', '')
    // "\0" marks where a line was erased.
    .replace(/(?:\r|\x1b\[1?G)\x1b\[0?K|\x1b\[2K/g, '\0')
    .replace(/\x1b[\]PX^_][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?/g, '')
    .replace(/(?:\x1b\[|\x9b)([0-?]*)[ -/]*([@-~]?)/g, (_code, count: string, kind: string) => {
      if (kind === 'C') return ' '.repeat(Math.min(Number(count) || 1, 500));
      return 'HfEBd'.includes(kind) && kind ? '\n' : '';
    })
    .replace(/\x1b[ -/]*[0-~]?/g, '')
    .replace(/\r+/g, '\r')
    .replace(/\r\n?/g, '\n')
    .split('\n').map((line) => line.slice(line.lastIndexOf('\0') + 1)).join('\n')
    .replace(/(?![\n\t])\p{Cc}/gu, '')
    // Text that people don't see could carry instructions.
    .replace(/[\u200b\u2060\ufeff\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}]/gu, '')
    .replace(/\n{4,}/g, '\n\n\n');
}

/** Text from an agent, safe to show in a terminal: it can't move the cursor, change colours or hide anything. */
export const safeText = (text: string): string => plainText(text).replaceAll('\t', '    ');

/** A command exactly as it is, with every character that wouldn't show written as its code. */
export function exactText(text: string): string {
  return text.replace(/(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|(?! )\p{Zs}/gu, (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`);
}
