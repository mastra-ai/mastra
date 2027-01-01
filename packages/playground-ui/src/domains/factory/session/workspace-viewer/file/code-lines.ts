import type { PlacedEdit } from '../live-edit/place-edit';
import type { Highlighted } from '@/ds/components/Code';
import type { HighlightToken } from '@/ds/components/CodeEditor';

/** `added` is on the branch already; `removed` and `typed` are the edit being made. */
export type CodeLineTone = 'plain' | 'added' | 'removed' | 'typed';

export interface CodeLine {
  text: string;
  tone: CodeLineTone;
  /** Absent for a line that isn't in the file yet. */
  number?: number;
  /** The line's place in the code its colors come from. */
  index: number;
  /** It opens or closes the tinted block it is in. */
  opens?: boolean;
  closes?: boolean;
}

/** The file's own lines from `from` up to `to`, those in `added` tinted. */
export function fileLines(lines: readonly string[], from: number, to: number, added: ReadonlySet<number>): CodeLine[] {
  const isAdded = (at: number) => at >= from && at < to && added.has(at);
  return lines.slice(from, to).map((text, offset) => {
    const index = from + offset;
    if (!isAdded(index)) return { text, tone: 'plain', number: index + 1, index };
    return {
      text,
      tone: 'added',
      number: index + 1,
      index,
      opens: !isAdded(index - 1),
      closes: !isAdded(index + 1),
    };
  });
}

/** The lines an edit takes out keep their numbers; the ones it types have none until they are in the file. */
export function editLines(lines: readonly string[], edit: PlacedEdit): { removed: CodeLine[]; typed: CodeLine[] } {
  const { kind, start, end, typed } = edit;
  const removed = kind === 'write' ? [] : lines.slice(start, end);
  return {
    removed: removed.map((text, at) => ({
      text,
      tone: 'removed',
      number: start + at + 1,
      index: start + at,
      opens: at === 0,
      closes: at === removed.length - 1 && typed.length === 0,
    })),
    typed: typed.map((text, at) => ({
      text,
      tone: 'typed',
      number: kind === 'write' ? at + 1 : undefined,
      index: start + at,
      opens: at === 0 && removed.length === 0,
      closes: at === typed.length - 1,
    })),
  };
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
 * uncolored while the next pass is on its way. A line still being typed keeps the colors of what it had.
 */
export function lineTokens(line: CodeLine, passes: readonly (ColorPass | undefined)[]): readonly HighlightToken[] {
  const [own] = passes;
  const tokens = own?.tokens[line.index];
  const colored = own?.texts[line.index];
  if (tokens && colored === line.text) return tokens;
  if (tokens && colored && line.tone === 'typed' && line.text.startsWith(colored)) {
    return [...tokens, { content: line.text.slice(colored.length) }];
  }
  for (const pass of passes) {
    const same = pass?.byText.get(line.text);
    const found = same === undefined ? undefined : pass?.tokens[same];
    if (found) return found;
  }
  return line.text ? [{ content: line.text }] : [];
}
