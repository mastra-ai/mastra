import type { Highlighted } from '@/ds/components/Code';
import type { HighlightToken } from '@/ds/components/CodeEditor';

/** `added` is a line the branch added. */
export type CodeLineTone = 'plain' | 'added';

export interface CodeLine {
  text: string;
  tone: CodeLineTone;
  /** The line's place in the file, counting from 0. */
  index: number;
  /** It opens or closes the tinted block it is in. */
  opens?: boolean;
  closes?: boolean;
}

/** The file's lines, those in `added` tinted. */
export function fileLines(lines: readonly string[], added: ReadonlySet<number>): CodeLine[] {
  return lines.map((text, index) => {
    if (!added.has(index)) return { text, tone: 'plain', index };
    return { text, tone: 'added', index, opens: !added.has(index - 1), closes: !added.has(index + 1) };
  });
}

/** One pass of the highlighter, looked up by line. A pass lands a moment after the code it is for. */
export interface ColorPass {
  tokens: readonly HighlightToken[][];
  texts: readonly string[];
  byText: ReadonlyMap<string, number>;
}

export function colorPass({ code, tokens }: Highlighted): ColorPass {
  const texts = code.split('\n');
  return { tokens, texts, byText: new Map(texts.map((text, at) => [text, at])) };
}

/**
 * A line's colors: from its own place in the pass, else from a line that reads the same, so nothing flashes
 * uncolored while the next pass is on its way.
 */
export function lineTokens(line: CodeLine, pass: ColorPass | undefined): readonly HighlightToken[] {
  const own = pass?.texts[line.index] === line.text ? line.index : pass?.byText.get(line.text);
  const tokens = own === undefined ? undefined : pass?.tokens[own];
  if (tokens) return tokens;
  return line.text ? [{ content: line.text }] : [];
}
