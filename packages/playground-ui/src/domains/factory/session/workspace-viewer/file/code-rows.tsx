import { memo } from 'react';
import type { RefObject } from 'react';

import type { CodeLine, CodeLineTone } from './code-lines';
import type { HighlightToken } from '@/ds/components/CodeEditor';
import { useInView } from '@/hooks/use-in-view';
import { cn } from '@/lib/utils';

const CHUNK_LINES = 64;

export interface ColoredLine extends CodeLine {
  tokens: readonly HighlightToken[];
}

const heightOf = (lines: readonly ColoredLine[]) => `${lines.length * 1.25}rem`;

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
        style={{ containIntrinsicBlockSize: `auto ${heightOf(lines)}` }}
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

/** Holds a chunk's place, and draws its lines while they are within a screen of showing. */
function ChunkNearScreen({
  lines,
  viewportRef,
}: {
  lines: readonly ColoredLine[];
  viewportRef: RefObject<HTMLElement | null>;
}) {
  const { inView, setRef } = useInView({ root: viewportRef, rootMargin: '100%' });
  return (
    <span ref={setRef} className="block" style={{ height: heightOf(lines) }}>
      {inView ? <CodeChunk lines={lines} /> : null}
    </span>
  );
}

/** Lines of code in chunks. Given what they scroll in, only the chunks near the screen are drawn. */
export const CodeRows = memo(function CodeRows({
  lines,
  viewportRef,
}: {
  lines: readonly ColoredLine[];
  viewportRef?: RefObject<HTMLElement | null>;
}) {
  const chunks = Array.from({ length: Math.ceil(lines.length / CHUNK_LINES) }, (_, at) => at);
  return chunks.map(at => {
    const chunk = lines.slice(at * CHUNK_LINES, (at + 1) * CHUNK_LINES);
    return viewportRef ? (
      <ChunkNearScreen key={at} lines={chunk} viewportRef={viewportRef} />
    ) : (
      <CodeChunk key={at} lines={chunk} />
    );
  });
});
