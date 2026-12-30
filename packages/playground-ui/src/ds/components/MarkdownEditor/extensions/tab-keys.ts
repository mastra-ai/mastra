import { indentUnit, syntaxTree } from '@codemirror/language';
import { Prec } from '@codemirror/state';
import type { ChangeSpec, EditorState, StateCommand, Text } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';

type ListItem = { indent: number; content: number };

const listItemPattern = /^([ \t]*)(?:[-*+]|\d{1,9}[.)])[ \t]/;
const closingFence = /^\s*(?:```|~~~)/;
const indentOf = (text: string) => text.length - text.trimStart().length;

/** The list item on line `number`, if the parser reads its mark as one: in code or raw HTML a `- ` is only text. */
function listItemAt(state: EditorState, number: number): ListItem | null {
  const line = state.doc.line(number);
  const match = listItemPattern.exec(line.text);
  if (!match) return null;
  const indent = match[1]?.length ?? 0;
  if (syntaxTree(state).resolveInner(line.from + indent, 1).name !== 'ListMark') return null;
  return { indent, content: match[0].length };
}

/** The nearest earlier item `accept` takes, looking only within the same list: true takes it, null stops. */
function earlierItem(state: EditorState, number: number, accept: (item: ListItem) => boolean | null): ListItem | null {
  for (let previous = number - 1; previous >= 1; previous--) {
    const text = state.doc.line(previous).text;
    if (text.trim() === '') continue;
    const item = listItemAt(state, previous);
    if (!item) {
      if (indentOf(text) === 0) return null;
      continue;
    }
    const verdict = accept(item);
    if (verdict !== false) return verdict ? item : null;
  }
  return null;
}

/** The last line nested under the item on `number`, so its children move with it. */
function lastNestedLine(doc: Text, number: number, indent: number) {
  let last = number;
  for (let next = number + 1; next <= doc.lines; next++) {
    const text = doc.line(next).text;
    if (text.trim() === '') continue;
    if (indentOf(text) <= indent) break;
    last = next;
  }
  return last;
}

function shiftLines(doc: Text, first: number, last: number, delta: number): ChangeSpec[] {
  const changes: ChangeSpec[] = [];
  for (let number = first; number <= last; number++) {
    const line = doc.line(number);
    if (line.text.trim() === '') continue;
    if (delta > 0) changes.push({ from: line.from, insert: ' '.repeat(delta) });
    else changes.push({ from: line.from, to: line.from + Math.min(-delta, indentOf(line.text)) });
  }
  return changes;
}

const literalBlocks: Record<string, true> = {
  FencedCode: true,
  CodeBlock: true,
  HTMLBlock: true,
  CommentBlock: true,
  ProcessingInstructionBlock: true,
};

/** Whether the text at `pos` is markdown kept as written (code, raw HTML), where a `- ` is literal, not a list mark. */
function inLiteralBlock(state: EditorState, pos: number) {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
    if (literalBlocks[node.name] === true) return true;
  }
  return false;
}

/**
 * Tab nests a list item under the one before it, lining its mark up with that item's text, and Shift-Tab moves it
 * out a level. An item with nowhere to go, or a selection touching code or raw HTML, leaves the key to the browser.
 */
function shiftListItem(direction: 1 | -1): StateCommand {
  return ({ state, dispatch }) => {
    const { doc } = state;
    const number = doc.lineAt(state.selection.main.head).number;
    const item = listItemAt(state, number);
    if (!item) return false;
    if (selectedLines(state).some(line => inLiteralBlock(state, line.from + indentOf(line.text)))) return false;
    const target =
      direction > 0
        ? earlierItem(state, number, candidate =>
            candidate.indent < item.indent ? null : candidate.indent === item.indent,
          )?.content
        : earlierItem(state, number, candidate => candidate.indent < item.indent)?.indent;
    if (target === undefined) return false;
    const changes = shiftLines(doc, number, lastNestedLine(doc, number, item.indent), target - item.indent);
    dispatch(
      state.update({ changes, scrollIntoView: true, userEvent: direction > 0 ? 'input.indent' : 'delete.dedent' }),
    );
    return true;
  };
}

/** Whether `pos` is on a line between a code fence's opening and closing lines. */
function insideFence(state: EditorState, pos: number) {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1); node; node = node.parent) {
    if (node.name !== 'FencedCode') continue;
    const line = state.doc.lineAt(pos).number;
    const first = state.doc.lineAt(node.from).number;
    const last = state.doc.lineAt(node.to);
    const closed = last.number > first && closingFence.test(last.text);
    return line > first && (!closed || line < last.number);
  }
  return false;
}

/** Each line a selection touches, once. */
function selectedLines(state: EditorState) {
  const numbers = new Set<number>();
  for (const range of state.selection.ranges) {
    const last = state.doc.lineAt(range.to).number;
    for (let number = state.doc.lineAt(range.from).number; number <= last; number++) numbers.add(number);
  }
  return [...numbers].map(number => state.doc.line(number));
}

/**
 * In fenced code, Tab indents as in a code editor: at the caret, or every selected line; Shift-Tab outdents. A
 * selection reaching past the fence leaves the key to the browser, so prose and the fence lines never move.
 */
function shiftCode(direction: 1 | -1): StateCommand {
  return ({ state, dispatch }) => {
    const lines = selectedLines(state);
    if (!lines.every(line => insideFence(state, line.from))) return false;
    const unit = state.facet(indentUnit);
    if (direction > 0 && state.selection.ranges.every(range => range.empty)) {
      dispatch(state.update(state.replaceSelection(unit), { scrollIntoView: true, userEvent: 'input' }));
      return true;
    }
    const changes = lines.map(line =>
      direction > 0
        ? { from: line.from, insert: unit }
        : { from: line.from, to: line.from + Math.min(unit.length, indentOf(line.text)) },
    );
    dispatch(state.update({ changes, userEvent: direction > 0 ? 'input.indent' : 'delete.dedent' }));
    return true;
  };
}

/** A read-only editor's text can't change, so Tab moves focus on there as anywhere else. */
const unlessReadOnly =
  (command: StateCommand): StateCommand =>
  target =>
    !target.state.readOnly && command(target);

/**
 * Tab only indents where indentation means something: it nests list items and indents fenced code. Anywhere else it
 * moves focus on, so the editor never traps the keyboard and prose never turns into an indented code block.
 */
export const tabKeys = Prec.high(
  keymap.of([
    { key: 'Tab', run: unlessReadOnly(shiftCode(1)), shift: unlessReadOnly(shiftCode(-1)) },
    { key: 'Tab', run: unlessReadOnly(shiftListItem(1)), shift: unlessReadOnly(shiftListItem(-1)) },
  ]),
);
