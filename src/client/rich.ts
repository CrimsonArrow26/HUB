import { lexer, type Token, type Tokens } from 'marked';
import { safeText } from '../shared/text.ts';

/** What a colour means. Words always say it too. */
export type Tone = 'quiet' | 'good' | 'bad' | 'wait' | 'accent';
export type Span = {
  text: string; bold?: boolean; italic?: boolean; struck?: boolean; code?: boolean; tone?: Tone;
  /** The colour of an agent, see `agentColour`. */
  agent?: number | undefined;
};
export type Block =
  | { kind: 'text'; spans: Span[] }
  | { kind: 'heading'; level: number; spans: Span[] }
  | { kind: 'code'; language: string; text: string }
  | { kind: 'list'; start: number | null; items: Block[][] }
  | { kind: 'table'; head: Span[][]; rows: Span[][][] }
  | { kind: 'quote'; blocks: Block[] }
  | { kind: 'rule' };

/** Longer texts are shown as they are, so that reading them can't hold up the interface. */
const MAX_CHARACTERS = 100_000;

export const say = (text: string, style: Omit<Span, 'text'> = {}): Block => ({ kind: 'text', spans: [{ text, ...style }] });
export const table = (head: string[], rows: (string | Span)[][]): Block => ({
  kind: 'table', head: head.map((text) => [{ text }]), rows: rows.map((row) => row.map((cell) => [typeof cell === 'string' ? { text: cell } : cell])),
});

/**
 * An agent's text with its headings, lists, tables and code. Nothing is left out: HTML stays text,
 * pictures aren't loaded, and a link shows the address it leads to.
 */
export function parseRich(text: string): Block[] {
  const safe = safeText(text);
  if (safe.length > MAX_CHARACTERS) return [say(safe)];
  try {
    return blocksOf(lexer(safe, { gfm: true, breaks: true }));
  } catch {
    // Such as quotes nested thousands deep.
    return [say(safe)];
  }
}

function blocksOf(tokens: Token[]): Block[] {
  return (tokens as MarkedToken[]).flatMap((token): Block[] => {
    switch (token.type) {
      case 'space':
      case 'checkbox':
        return [];
      case 'heading':
        return [{ kind: 'heading', level: token.depth, spans: spansOf(token.tokens) }];
      case 'paragraph':
      case 'text':
        return [{ kind: 'text', spans: token.tokens ? spansOf(token.tokens) : [{ text: token.text }] }];
      case 'code':
        return [{ kind: 'code', language: token.lang?.trim() ?? '', text: token.text }];
      case 'blockquote':
        return [{ kind: 'quote', blocks: blocksOf(token.tokens) }];
      case 'hr':
        return [{ kind: 'rule' }];
      case 'list':
        return [{
          kind: 'list', start: token.ordered ? Number(token.start) : null,
          items: token.items.map((item) => {
            const inside = blocksOf(item.tokens);
            if (!item.task) return inside;
            const box: Span = { text: item.checked ? '[x] ' : '[ ] ' };
            const [first, ...rest] = inside;
            return first?.kind === 'text' ? [{ kind: 'text', spans: [box, ...first.spans] }, ...rest] : [{ kind: 'text', spans: [box] }, ...inside];
          }),
        }];
      case 'table':
        // Cells past the last heading would vanish.
        if (token.raw.trim().split('\n').some((line) => cellCount(line) > token.header.length)) return [say(token.raw.trimEnd())];
        return [{ kind: 'table', head: token.header.map((cell) => spansOf(cell.tokens)), rows: token.rows.map((row) => row.map((cell) => spansOf(cell.tokens))) }];
      default:
        return [say((token as Token).raw.trimEnd())];
    }
  });
}
type MarkedToken =
  | Tokens.Space | Tokens.Checkbox | Tokens.Heading | Tokens.Paragraph | Tokens.Text | Tokens.Code | Tokens.Blockquote | Tokens.Hr | Tokens.List | Tokens.Table;

const cellCount = (line: string): number => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).length;

function spansOf(tokens: Token[], style: Omit<Span, 'text'> = {}): Span[] {
  return tokens.flatMap((token): Span[] => {
    const inside = (more: Omit<Span, 'text'>) => spansOf((token as Tokens.Strong).tokens, { ...style, ...more });
    switch (token.type) {
      case 'strong': return inside({ bold: true });
      case 'em': return inside({ italic: true });
      case 'del': return inside({ struck: true });
      case 'codespan': return [{ ...style, code: true, text: token.text }];
      case 'br': return [{ ...style, text: '\n' }];
      case 'escape': return [{ ...style, text: token.text }];
      case 'text': return token.tokens ? spansOf(token.tokens, style) : [{ ...style, text: token.text }];
      case 'link':
      case 'image': {
        const { text, href, title, tokens: label } = token as Tokens.Link;
        const isPlain = token.type === 'link' && !title && (href === text || href === `mailto:${text}` || href === `http://${text}`);
        return [...(token.type === 'link' ? spansOf(label, style) : [{ ...style, text }]), ...(isPlain ? [] : [{ ...style, text: ` (${href}${title ? ` "${title}"` : ''})` }])];
      }
      default: return [{ ...style, text: token.raw }];
    }
  });
}

/** The words alone, for one short line. */
export function flatText(blocks: Block[]): string {
  const words = (spans: Span[]) => spans.map(({ text }) => text).join('');
  return blocks.map((block): string => {
    switch (block.kind) {
      case 'text': case 'heading': return words(block.spans);
      case 'code': return block.text;
      case 'list': return block.items.map(flatText).join(', ');
      case 'table': return [block.head, ...block.rows].map((row) => row.map(words).join(', ')).join('; ');
      case 'quote': return flatText(block.blocks);
      case 'rule': return '';
    }
  }).filter(Boolean).join(' ').replace(/\s*\n\s*/g, ' ');
}

/** The tone of one line of a diff. */
export const diffTone = (line: string): Tone | undefined =>
  /^\+(?!\+\+)/.test(line) ? 'good' : /^-(?!--)/.test(line) ? 'bad' : /^@@/.test(line) ? 'accent' : undefined;

export const AGENT_COLOURS = 5;
/** Cyan, chosen by the owner. */
const ANTIGRAVITY_COLOUR = AGENT_COLOURS;
/** Agents keep their colour while the room exists. Null for you and the hub. */
export function agentColour(agents: { id: string; platform?: string }[], id: string | null): number | undefined {
  const index = agents.findIndex((agent) => agent.id === id);
  if (agents[index]?.platform === 'antigravity') return ANTIGRAVITY_COLOUR;
  return index < 0 ? undefined : index % AGENT_COLOURS;
}
