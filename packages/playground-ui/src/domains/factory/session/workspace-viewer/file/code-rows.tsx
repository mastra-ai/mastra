import { memo } from 'react';

import type { CodeLine, CodeLineTone } from './code-lines';
import type { HighlightToken } from '@/ds/components/CodeEditor';
import { cn } from '@/lib/utils';

const CHUNK_LINES = 64;

export interface ColoredLine extends CodeLine {
  tokens: readonly HighlightToken[];
}

const rowClass = cn(
  'relative me-6 block h-5 ps-16 whitespace-pre',
  // Drawn, not written, so copied code carries no numbers.
  'before:absolute before:start-0 before:w-10 before:text-end before:text-subtle-foreground before:tabular-nums before:content-[attr(data-number)]',
  'after:absolute after:inset-y-0 after:start-12',
);

const toneClass: Record<CodeLineTone, string> = {
  plain: '',
  added: 'bg-success-subtle after:w-[3px] after:bg-success-indicator',
};

function CodeRow({ line }: { line: ColoredLine }) {
  let offset = 0;
  return (
    <span
      data-line={line.tone}
      data-number={line.index + 1}
      className={cn(rowClass, toneClass[line.tone], line.opens && 'rounded-t-lg', line.closes && 'rounded-b-lg')}
    >
      {line.tokens.map(token => {
        const key = offset;
        offset += token.content.length;
        return (
          <span key={key} className={token.className}>
            {token.content}
          </span>
        );
      })}
      {'\n'}
    </span>
  );
}

function sameTokens(a: readonly HighlightToken[], b: readonly HighlightToken[]) {
  return (
    a === b ||
    (a.length === b.length &&
      a.every((token, at) => token.content === b[at]?.content && token.className === b[at]?.className))
  );
}

function sameLine(a: ColoredLine, b: ColoredLine | undefined) {
  return (
    a === b ||
    (b !== undefined &&
      a.tone === b.tone &&
      a.index === b.index &&
      a.opens === b.opens &&
      a.closes === b.closes &&
      sameTokens(a.tokens, b.tokens))
  );
}

/**
 * A run of lines that renders again only when one of them reads or looks different, however often the code around
 * it does. The browser lays out only the runs on screen.
 */
const CodeChunk = memo(
  function CodeChunk({ lines }: { lines: readonly ColoredLine[] }) {
    return (
      <span
        className="block [content-visibility:auto]"
        style={{ containIntrinsicBlockSize: `auto ${lines.length * 1.25}rem` }}
      >
        {lines.map((line, at) => (
          <CodeRow key={at} line={line} />
        ))}
      </span>
    );
  },
  (previous, next) =>
    previous.lines.length === next.lines.length && previous.lines.every((line, at) => sameLine(line, next.lines[at])),
);

/** Lines of code in chunks. */
export const CodeRows = memo(function CodeRows({ lines }: { lines: readonly ColoredLine[] }) {
  const chunks = Array.from({ length: Math.ceil(lines.length / CHUNK_LINES) }, (_, at) => at);
  return chunks.map(at => <CodeChunk key={at} lines={lines.slice(at * CHUNK_LINES, (at + 1) * CHUNK_LINES)} />);
});
