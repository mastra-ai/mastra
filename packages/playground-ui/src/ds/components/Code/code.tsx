import * as React from 'react';

import { useHighlight } from './use-highlight';
import type { Highlighted } from './use-highlight';
import { textTones } from '@/ds/primitives/text';
import { focusRing } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

const sizes = {
  caption: 'text-caption',
  meta: 'text-meta',
};

const overflows = {
  wrap: 'whitespace-pre-wrap wrap-anywhere',
  scroll: 'whitespace-pre',
};

export interface CodeProps extends React.HTMLAttributes<HTMLPreElement> {
  code: string;
  lang?: string;
  /** Per-line class, e.g. for diff or search highlighting. When set, every line is wrapped in a `[data-line]` span. */
  lineClassName?: (lineIndex: number, lineText: string) => string | undefined;
  /** Type size: `caption` for a block of code, `meta` for a dense one. Omitted, it takes the size of the text around it. */
  size?: keyof typeof sizes;
  /** Ink of the text: `muted` for a detail under a message, `destructive` for an error. Omitted, it takes the color of the text around it. */
  tone?: keyof typeof textTones;
  /**
   * `wrap` breaks long lines anywhere, best for logs, errors and payloads. `scroll` keeps columns behind a horizontal
   * scroll, best for source. Either way a code block given a `max-h-*` scrolls instead of spilling.
   */
  overflow?: keyof typeof overflows;
  /** Sets the code in its own tinted, rounded box (a result, an error, a log), apart from the surface around it. */
  inset?: boolean;
}

/** Colors from an earlier pass still hold when the new code only appends to the old. */
function usableHighlight(highlighted: Highlighted | null, code: string, lang?: string): Highlighted | null {
  if (!highlighted || highlighted.lang !== lang) return null;
  return code.startsWith(highlighted.code) ? highlighted : null;
}

/**
 * Low-level syntax-highlighted renderer shared by `CodeBlock` and `MarkdownRenderer`.
 * Tokens come from the CodeMirror/Lezer grammars and carry `syntax-*` role
 * classes (components.css) backed by the `--syntax-*` variables, so colors
 * match the editors and theme switching is pure CSS — no ThemeProvider
 * required. Renders plain text while highlighting is pending or when the
 * language is missing/unknown.
 *
 * A streaming fence re-renders on every delta while highlighting stays a sample
 * behind. Dropping the previous tokens each time would strobe the whole block
 * between colored and plain, so the settled prefix keeps its colors and only
 * the newly arrived tail waits, uncolored, for the next pass.
 */
export const Code = React.memo(function Code({
  code,
  lang,
  lineClassName,
  size,
  tone,
  overflow,
  inset,
  className,
  ...rest
}: CodeProps) {
  const highlighted = useHighlight(code, lang);
  // A focusable block (a scrolling region) shows the focus ring.
  const props = {
    ...rest,
    className: cn(
      'overflow-auto',
      focusRing,
      size && sizes[size],
      tone && textTones[tone],
      overflow && overflows[overflow],
      inset && 'rounded-lg bg-nested px-3 py-2',
      className,
    ),
  };

  const usable = usableHighlight(highlighted, code, lang);
  if (!usable) {
    if (!lineClassName) return <pre {...props}>{code}</pre>;
    const lines = code.split('\n');
    return (
      <pre {...props}>
        {lines.map((text, i) => (
          <React.Fragment key={i}>
            <span data-line={i} className={lineClassName(i, text)}>
              {text}
            </span>
            {i !== lines.length - 1 && '\n'}
          </React.Fragment>
        ))}
      </pre>
    );
  }

  const tail = code.slice(usable.code.length);
  let codeOffset = 0;

  return (
    <pre {...props}>
      <code className="font-[inherit]">
        {usable.tokens.map((line, lineIndex) => {
          const lineOffset = codeOffset;
          let tokenOffset = lineOffset;
          const tokenSpans = line.map(token => {
            const key = tokenOffset;
            tokenOffset += token.content.length;

            return (
              <span key={key} className={token.className}>
                {token.content}
              </span>
            );
          });

          codeOffset = tokenOffset + 1;

          return (
            <React.Fragment key={lineOffset}>
              {lineClassName ? (
                <span
                  data-line={lineIndex}
                  className={lineClassName(lineIndex, line.map(token => token.content).join(''))}
                >
                  {tokenSpans}
                </span>
              ) : (
                <span>{tokenSpans}</span>
              )}
              {lineIndex !== usable.tokens.length - 1 && '\n'}
            </React.Fragment>
          );
        })}
        {tail}
      </code>
    </pre>
  );
});
