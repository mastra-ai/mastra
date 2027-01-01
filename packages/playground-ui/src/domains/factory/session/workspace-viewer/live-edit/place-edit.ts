import { contentLines } from '../file/content-lines';
import type { EditText } from './agent-edit';

/** An edit laid over the file's current lines: `typed` takes the place of the lines from `start` up to `end`. */
export interface PlacedEdit {
  /** `write` leaves nothing of the file, so there is no old line to draw beside the new ones. */
  kind: EditText['kind'];
  start: number;
  end: number;
  typed: string[];
  /** The text goes on: draw the cursor at its end. */
  typing: boolean;
}

/** The line a position is on, counting from 0. */
function lineAt(content: string, position: number): number {
  let line = 0;
  for (let at = content.indexOf('\n'); at !== -1 && at < position; at = content.indexOf('\n', at + 1)) line++;
  return line;
}

function commonLines(a: readonly string[], b: readonly string[], limit: number): number {
  let count = 0;
  while (count < limit && a[count] === b[count]) count++;
  return count;
}

/** Whether the file already holds the finished edit, as a read right after the tool ran does. */
function isApplied(content: string, { oldText, newText }: { oldText: string; newText: string }): boolean {
  if (!content.includes(oldText)) return true;
  // The new text often repeats the old one around what it adds.
  return newText.includes(oldText) && content.includes(newText);
}

/**
 * Where an edit goes in the file and what it changes there, in whole lines. Lines it repeats unchanged stay the
 * file's own: those above at once, those below once the text is whole. Undefined when there is nothing to draw.
 */
export function placeEdit(content: string, text: EditText, typing: boolean): PlacedEdit | undefined {
  const lines = contentLines(content);
  if (text.kind === 'write') {
    if (!typing && text.content === content) return undefined;
    // While it is being written, the line after the last break is where the next word goes.
    const typed = typing ? text.content.split('\n') : contentLines(text.content);
    return { kind: 'write', start: 0, end: lines.length, typed, typing };
  }
  if (!typing && isApplied(content, text)) return undefined;
  const from = content.indexOf(text.oldText);
  if (from === -1) return undefined;

  const to = from + text.oldText.length;
  const start = lineAt(content, from);
  const lineStart = content.lastIndexOf('\n', from - 1) + 1;
  const before = from === 0 ? '' : content.slice(lineStart, from);
  const lead = `${before}${text.newText}`;
  // Old text ending on a line break leaves the line after it alone, unless the new text drops that break.
  const leavesNextLine = text.oldText.endsWith('\n') && (typing || lead === '' || lead.endsWith('\n'));
  const end = Math.min(lineAt(content, to) + (leavesNextLine ? 0 : 1), lines.length);
  const lineEnd = content.indexOf('\n', to);
  const after = leavesNextLine ? '' : content.slice(to, lineEnd === -1 ? undefined : lineEnd);

  const typed = `${lead}${typing ? '' : after}`.split('\n');
  const endsOnBreak = leavesNextLine || lineEnd === -1;
  if (!typing && endsOnBreak && typed.at(-1) === '') typed.pop();

  const removed = lines.slice(start, end);
  // The line being typed isn't whole yet, so it can't be told from the one it replaces.
  const whole = typing ? typed.length - 1 : typed.length;
  const above = commonLines(removed, typed, Math.min(removed.length, whole));
  const below = typing
    ? 0
    : commonLines(
        removed.slice(above).toReversed(),
        typed.slice(above).toReversed(),
        Math.min(removed.length, typed.length) - above,
      );
  return {
    kind: 'replace',
    start: start + above,
    end: end - below,
    typed: typed.slice(above, typed.length - below),
    typing,
  };
}
