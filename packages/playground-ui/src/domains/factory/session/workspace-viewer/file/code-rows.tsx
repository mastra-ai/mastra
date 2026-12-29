import { memo } from 'react';
import type { Ref, RefObject } from 'react';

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
  // Number and sign are drawn, not written, so copied code carries neither.
  'before:absolute before:start-0 before:w-10 before:text-end before:text-subtle-foreground before:tabular-nums before:content-[attr(data-number)]',
  'after:absolute after:inset-y-0 after:start-12',
);

const signClass = 'after:content-[attr(data-sign)]';

const toneClass: Record<CodeLineTone, string> = {
  plain: '',
  added: 'bg-success-subtle after:w-[3px] after:bg-success-indicator',
  typed: cn(signClass, 'bg-success-subtle after:text-success-indicator'),
  removed: cn(signClass, 'bg-destructive-subtle after:text-destructive-foreground'),
};

const TONE_SIGNS: Record<CodeLineTone, string | undefined> = {
  plain: undefined,
  added: undefined,
  removed: '-',
  typed: '+',
};

const cursor = (
  <span aria-hidden data-testid="agent-cursor" className="inline-block h-4 w-2 bg-foreground align-middle" />
);

function CodeRow({ line, typing }: { line: ColoredLine; typing: boolean }) {
  let offset = 0;
  return (
    <span
      data-line={line.tone}
      data-number={line.number ?? ''}
      data-sign={TONE_SIGNS[line.tone]}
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
      {typing ? cursor : null}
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
      a.number === b.number &&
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
  function CodeChunk({ lines, typing }: { lines: readonly ColoredLine[]; typing: boolean }) {
    return (
      <span
        className="block [content-visibility:auto]"
        style={{ containIntrinsicBlockSize: `auto ${heightOf(lines)}` }}
      >
        {lines.map((line, at) => (
          <CodeRow key={at} line={line} typing={typing && at === lines.length - 1} />
        ))}
      </span>
    );
  },
  (previous, next) =>
    previous.typing === next.typing &&
    previous.lines.length === next.lines.length &&
    previous.lines.every((line, at) => sameLine(line, next.lines[at])),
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
      {inView ? <CodeChunk lines={lines} typing={false} /> : null}
    </span>
  );
}

/**
 * Lines of code in chunks; `typing` draws the agent's cursor at their end, and `endRef` marks it. Given what they
 * scroll in, only the chunks near the screen are drawn.
 */
export const CodeRows = memo(function CodeRows({
  lines,
  typing = false,
  endRef,
  viewportRef,
}: {
  lines: readonly ColoredLine[];
  typing?: boolean;
  endRef?: Ref<HTMLSpanElement>;
  viewportRef?: RefObject<HTMLElement | null>;
}) {
  const chunks = Array.from({ length: Math.ceil(lines.length / CHUNK_LINES) }, (_, at) => at);
  return (
    <>
      {chunks.map(at => {
        const chunk = lines.slice(at * CHUNK_LINES, (at + 1) * CHUNK_LINES);
        return viewportRef ? (
          <ChunkNearScreen key={at} lines={chunk} viewportRef={viewportRef} />
        ) : (
          <CodeChunk key={at} lines={chunk} typing={typing && at === chunks.length - 1} />
        );
      })}
      {endRef ? <span ref={endRef} aria-hidden className="block" /> : null}
    </>
  );
});
