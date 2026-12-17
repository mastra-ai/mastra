import { syntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState, Facet, Prec, RangeSet, RangeValue } from '@codemirror/state';
import type { Line, Range, SelectionRange, StateCommand } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';

const blanksAt = (text: string, offset: number) => text.slice(offset).length - text.slice(offset).trimStart().length;

/**
 * Where the text of a line starts after the markup the preview hides at its front: heading `#`s, quote `>`s and
 * bullet `-`s, with the indentation and spaces around them. Undefined when the line starts with none of them.
 */
export function blockMarksEnd(state: EditorState, line: Line): number | undefined {
  const tree = syntaxTree(state);
  let pos = line.from + blanksAt(line.text, 0);
  let end: number | undefined;
  while (pos <= line.to) {
    const node = tree.resolveInner(pos, 1);
    const parent = node.parent;
    const isMark =
      (node.name === 'HeaderMark' && parent?.name.startsWith('ATXHeading') && node.from === parent.from) ||
      node.name === 'QuoteMark' ||
      (node.name === 'ListMark' && parent?.parent?.name === 'BulletList');
    if (node.from !== pos || !isMark) break;
    end = node.to + blanksAt(line.text, node.to - line.from);
    pos = end;
  }
  return end;
}

const revealsActiveLines = Facet.define<boolean, boolean>({ combine: values => values.includes(true) });

/** Every line the selection touches shows its block marks as typed, the way Obsidian shows `## ` on the caret's line. */
export const activeLineMarkup = revealsActiveLines.of(true);

/**
 * Without `activeLineMarkup`, the marks show only on an empty block being written, so `## ` stays visible until its
 * first word and the text of a written block never jumps sideways when the caret enters it.
 */
export function blockMarksShown(state: EditorState, line: Line, end: number, selection: readonly SelectionRange[]) {
  if (state.facet(revealsActiveLines)) return selection.some(range => range.from <= line.to && range.to >= line.from);
  return end === line.to && selection.some(range => range.head >= line.from && range.head <= line.to);
}

function hiddenEnd(state: EditorState, line: Line) {
  const end = blockMarksEnd(state, line);
  if (end === undefined || blockMarksShown(state, line, end, state.selection.ranges)) return undefined;
  return end;
}

/**
 * A caret inside hidden markup would type in front of `## ` and turn the heading into text, so it moves to where
 * the text starts. Moving left from the text start goes on to the end of the previous line instead.
 */
const caretAfterHiddenMarks = EditorState.transactionFilter.of(transaction => {
  if (!transaction.selection) return transaction;
  const { state, startState } = transaction;
  let moved = false;
  const ranges = state.selection.ranges.map((range, index) => {
    const line = state.doc.lineAt(range.head);
    const end = hiddenEnd(state, line);
    if (end === undefined || range.head >= end) return range;
    moved = true;
    // Only a step left from the very start of the text leaves the line; Home and clicks stay on it.
    const fromTextStart = startState.selection.ranges[index]?.head === end;
    const goingLeft = !transaction.docChanged && fromTextStart && line.number > 1;
    const head = goingLeft ? line.from - 1 : end;
    return range.empty ? EditorSelection.cursor(head) : EditorSelection.range(range.anchor, head);
  });
  if (!moved) return transaction;
  return [transaction, { selection: EditorSelection.create(ranges, state.selection.mainIndex), sequential: true }];
});

class HiddenMarks extends RangeValue {}
const hiddenMarks = new HiddenMarks();

/** Backspace at the start of the text removes the whole `## `, so the line turns back into text in one step. */
const atomicMarks = EditorView.atomicRanges.of(view => {
  const ranges: Range<HiddenMarks>[] = [];
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to;) {
      const line = view.state.doc.lineAt(pos);
      const end = view.hasFocus ? hiddenEnd(view.state, line) : undefined;
      if (end !== undefined && end > line.from) ranges.push(hiddenMarks.range(line.from, end));
      pos = line.to + 1;
    }
  }
  return RangeSet.of(ranges);
});

/**
 * Enter at the start of a heading, quote or bullet's text opens a line above and keeps the block, as Notion does,
 * whether or not its marks are showing. Splitting there would leave an empty heading above, hidden once the caret
 * leaves it, and drop the text into a plain paragraph.
 */
const openLineAbove: StateCommand = ({ state, dispatch }) => {
  const { main } = state.selection;
  if (state.readOnly || state.selection.ranges.length > 1 || !main.empty) return false;
  const line = state.doc.lineAt(main.head);
  const end = blockMarksEnd(state, line);
  if (end !== main.head || end === line.to) return false;
  const above = state
    .sliceDoc(line.from, end)
    .replace(/#{1,6}\s+$/, '')
    .trimEnd();
  dispatch(
    state.update({
      changes: { from: line.from, insert: `${above}\n` },
      selection: { anchor: main.head + above.length + 1 },
      scrollIntoView: true,
      userEvent: 'input',
    }),
  );
  return true;
};

export const blockMarks = [
  caretAfterHiddenMarks,
  atomicMarks,
  Prec.highest(keymap.of([{ key: 'Enter', run: openLineAbove }])),
];
