import { useMemo, type ReactNode } from 'react';
import { diffTone, parseRich, type Block, type Span } from '../client/rich.ts';

/** An agent's text with its headings, lists, tables and code. */
export function Rich({ text }: { text: string }) {
  const blocks = useMemo(() => parseRich(text), [text]);
  return <Blocks blocks={blocks} />;
}

export function Blocks({ blocks }: { blocks: Block[] }) {
  return <div className="rich">{blocks.map((block, index) => <One key={index} block={block} />)}</div>;
}

function One({ block }: { block: Block }): ReactNode {
  switch (block.kind) {
    case 'text': return <p><Spans spans={block.spans} /></p>;
    case 'heading': return block.level <= 2 ? <h3><Spans spans={block.spans} /></h3> : <h4><Spans spans={block.spans} /></h4>;
    case 'rule': return <hr />;
    case 'quote': return <blockquote><Blocks blocks={block.blocks} /></blockquote>;
    case 'code': return <CodeBlock text={block.text} isDiff={/^(diff|patch)$/i.test(block.language)} />;
    case 'list': {
      const items = block.items.map((item, index) => <li key={index}><Blocks blocks={item} /></li>);
      return block.start === null ? <ul>{items}</ul> : <ol start={block.start}>{items}</ol>;
    }
    case 'table':
      return (
        <div className="table" role="region" aria-label="Table" tabIndex={0}>
          <table>
            <thead><tr>{block.head.map((cell, index) => <th key={index} scope="col"><Spans spans={cell} /></th>)}</tr></thead>
            <tbody>{block.rows.map((row, index) => <tr key={index}>{row.map((cell, column) => <td key={column}><Spans spans={cell} /></td>)}</tr>)}</tbody>
          </table>
        </div>
      );
  }
}

function CodeBlock({ text, isDiff }: { text: string; isDiff: boolean }) {
  if (!isDiff) return <pre className="block">{text}</pre>;
  return <pre className="block diff">{text.split('\n').map((line, index) => <span key={index} className={{ good: 'added', bad: 'removed' }[diffTone(line) as string]}>{line}{'\n'}</span>)}</pre>;
}

function Spans({ spans }: { spans: Span[] }) {
  return spans.map(({ text, bold, italic, struck, code, tone }, index) => {
    let shown: ReactNode = code ? <code>{text}</code> : text;
    if (bold) shown = <strong>{shown}</strong>;
    if (italic) shown = <em>{shown}</em>;
    if (struck) shown = <del>{shown}</del>;
    return <span key={index} className={tone && `tone-${tone}`}>{shown}</span>;
  });
}
