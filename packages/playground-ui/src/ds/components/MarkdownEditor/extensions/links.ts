import { syntaxTree } from '@codemirror/language';
import { Prec, RangeSet, RangeValue } from '@codemirror/state';
import type { EditorState, Range, SelectionRange, StateCommand } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';

/** `[text](url)`: `textFrom` and `textTo` bound the text, `urlTo` ends the URL, `to` is past the closing parenthesis. */
export type LinkSpan = { from: number; textFrom: number; textTo: number; urlTo: number; to: number; url: string };

/** A link the preview can fold to its text: it has text and a URL, and ends on the line its text ends on. */
export function linkFromNode(state: EditorState, node: SyntaxNode): LinkSpan | undefined {
  const [open, close] = node.getChildren('LinkMark');
  const url = node.getChild('URL');
  if (!open || !close || !url || open.to === close.from || state.doc.lineAt(close.from).to < node.to) return undefined;
  return {
    from: node.from,
    textFrom: open.to,
    textTo: close.from,
    urlTo: url.to,
    to: node.to,
    url: state.sliceDoc(url.from, url.to),
  };
}

/** The markup shows only while a caret is inside it: typing a URL after ⌘K, or after Edit in the link card. */
export const linkMarksShown = (link: LinkSpan, selection: readonly SelectionRange[]) =>
  selection.some(range => range.head > link.textTo && range.head < link.to);

function linksAround(state: EditorState, pos: number) {
  const links: LinkSpan[] = [];
  for (const side of [-1, 1] as const) {
    for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side); node; node = node.parent) {
      if (node.name !== 'Link') continue;
      const link = linkFromNode(state, node);
      if (link && !links.some(other => other.from === link.from)) links.push(link);
    }
  }
  return links;
}

/** The folded link at `pos`, counting both of its edges. */
export function hiddenLinkAt(state: EditorState, pos: number) {
  return linksAround(state, pos).find(
    link => link.from <= pos && pos <= link.to && !linkMarksShown(link, state.selection.ranges),
  );
}

class LinkMarkup extends RangeValue {}
const linkMarkup = new LinkMarkup();

/** Arrow keys step over the hidden `[` and `](url)`, so the caret never lands inside markup nobody can see. */
const atomicLinkMarkup = EditorView.atomicRanges.of(view => {
  const ranges: Range<LinkMarkup>[] = [];
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from,
      to,
      enter: ref => {
        if (ref.name !== 'Link') return;
        const link = linkFromNode(view.state, ref.node);
        if (link && !linkMarksShown(link, view.state.selection.ranges)) {
          ranges.push(linkMarkup.range(link.from, link.textFrom), linkMarkup.range(link.textTo, link.to));
        }
        return false;
      },
    });
  }
  return RangeSet.of(ranges, true);
});

function deleteRange(from: number, to: number): StateCommand {
  return ({ state, dispatch }) => {
    if (from < 0 || to > state.doc.length) return true;
    dispatch(state.update({ changes: { from, to }, scrollIntoView: true, userEvent: 'delete' }));
    return true;
  };
}

/**
 * Deleting next to a folded link edits its text, as in a rich text editor, instead of removing `](url)` as one
 * piece and leaving a broken `[text`. Removing the last character removes the link.
 */
function deleteAtLinkEdge(forward: boolean): StateCommand {
  return target => {
    const { state } = target;
    const { main } = state.selection;
    if (state.readOnly || state.selection.ranges.length > 1 || !main.empty) return false;
    const pos = main.head;
    const link = hiddenLinkAt(state, pos);
    if (!link) return false;
    const lastCharacter = link.textTo - link.textFrom <= 1;
    if (lastCharacter && (forward ? pos === link.textFrom : pos === link.textTo)) {
      return deleteRange(link.from, link.to)(target);
    }
    if (forward ? pos === link.from : pos === link.to) {
      if (lastCharacter) return deleteRange(link.from, link.to)(target);
      return forward
        ? deleteRange(link.textFrom, link.textFrom + 1)(target)
        : deleteRange(link.textTo - 1, link.textTo)(target);
    }
    if (forward ? pos === link.textTo : pos === link.textFrom) {
      return forward ? deleteRange(link.to, link.to + 1)(target) : deleteRange(link.from - 1, link.from)(target);
    }
    return false;
  };
}

/** Shows a folded link's markup with the caret after its URL, ready to edit. */
export const editLinkAtCaret: StateCommand = ({ state, dispatch }) => {
  const { main } = state.selection;
  if (state.readOnly || !main.empty) return false;
  const link = hiddenLinkAt(state, main.head);
  if (!link || main.head < link.textFrom || main.head > link.textTo) return false;
  dispatch(state.update({ selection: { anchor: link.urlTo }, scrollIntoView: true }));
  return true;
};

export const links = [
  atomicLinkMarkup,
  Prec.highest(
    keymap.of([
      { key: 'Mod-k', run: editLinkAtCaret },
      { key: 'Backspace', run: deleteAtLinkEdge(false) },
      { key: 'Delete', run: deleteAtLinkEdge(true) },
    ]),
  ),
];
