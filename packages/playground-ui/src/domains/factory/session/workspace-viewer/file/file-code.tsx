import { useMemo } from 'react';
import type { RefObject } from 'react';

import { colorPass, fileLines, lineTokens } from './code-lines';
import { CodeRows } from './code-rows';
import { contentLines } from './content-lines';
import { useHighlight } from '@/ds/components/Code';
import { MAX_HIGHLIGHT_LENGTH } from '@/ds/components/CodeEditor';
import type { HighlightLanguage } from '@/ds/components/CodeEditor';

const TAB_COLUMNS = 2;

const columns = (line: string) => line.length + (line.split('\t').length - 1) * (TAB_COLUMNS - 1);

export interface FileCodeProps {
  path: string;
  content: string;
  language?: HighlightLanguage;
  /** The lines the branch added, counting from 0. */
  added: ReadonlySet<number>;
  /** What the code scrolls in. */
  viewportRef: RefObject<HTMLElement | null>;
}

/** A whole file with the lines the branch added tinted. */
export function FileCode({ path, content, language, added, viewportRef }: FileCodeProps) {
  const lines = useMemo(() => contentLines(content), [content]);
  const longest = useMemo(() => lines.reduce((most, line) => Math.max(most, columns(line)), 0), [lines]);
  const highlighted = useHighlight(content, language);
  const colored = useMemo(() => {
    const pass = highlighted ? colorPass(highlighted) : undefined;
    return fileLines(lines, added).map(line => ({ ...line, tokens: lineTokens(line, pass) }));
  }, [lines, added, highlighted]);

  return (
    <pre aria-label={path} className="m-0 w-max min-w-full pb-16 text-body-sm [tab-size:2] text-foreground">
      <code className="block font-[inherit]" style={{ minWidth: `calc(${longest}ch + 6rem)` }}>
        {/* A small file is drawn whole, so the browser's own search finds everything in it. */}
        <CodeRows lines={colored} viewportRef={content.length > MAX_HIGHLIGHT_LENGTH ? viewportRef : undefined} />
      </code>
    </pre>
  );
}
