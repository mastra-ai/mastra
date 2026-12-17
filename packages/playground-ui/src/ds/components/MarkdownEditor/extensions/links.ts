import { syntaxTree } from '@codemirror/language';
import { findClusterBreak, Prec, RangeSet, RangeValue } from '@codemirror/state';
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
    url: state.sliceDoc(url.from, url.to).replace(/^<(.*)>$/, '$1'),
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

const hiddenLinksAt = (state: EditorState, pos: number) =>
  linksAround(state, pos).filter(link => !linkMarksShown(link, state.selection.ranges));

/** The position one whole character from `pos`, so an emoji or accented letter goes as one. */
function characterFrom(state: EditorState, pos: number, forward: boolean) {
  const line = state.doc.lineAt(pos);
  if (forward ? pos === line.to : pos === line.from) return forward ? pos + 1 : pos - 1;
  return line.from + findClusterBreak(line.text, pos - line.from, forward);
}

/** The first or last character of a folded link's text, or the whole link when that is all its text. */
function linkCharacter(state: EditorState, link: LinkSpan, forward: boolean) {
  const at = forward ? link.textFrom : link.textTo;
  const other = characterFrom(state, at, forward);
  const [from, to] = forward ? [at, other] : [other, at];
  return from <= link.textFrom && to >= link.textTo ? { from: link.from, to: link.to } : { from, to };
}

/** What Backspace or Delete at `pos` removes when a folded link sits on that side, or undefined to leave it to the editor. */
function deletionAtLinkEdge(state: EditorState, pos: number, forward: boolean) {
  const links = hiddenLinksAt(state, pos);
  // Right beside a link, or at the edge of its text: the link's own outer character.
  const touching = links.find(link =>
    forward ? link.from === pos || link.textFrom === pos : link.to === pos || link.textTo === pos,
  );
  if (touching) return linkCharacter(state, touching, forward);
  // At the inner edge of a link's text: the character beyond its hidden markup, in a neighbouring link if there is one.
  const leaving = links.find(link => (forward ? link.textTo === pos : link.textFrom === pos));
  if (!leaving) return undefined;
  const outside = forward ? leaving.to : leaving.from;
  const neighbour = hiddenLinksAt(state, outside).find(link => (forward ? link.from : link.to) === outside);
  if (neighbour) return linkCharacter(state, neighbour, forward);
  const other = characterFrom(state, outside, forward);
  if (other < 0 || other > state.doc.length) return { from: outside, to: outside };
  return forward ? { from: outside, to: other } : { from: other, to: outside };
}

/**
 * Deleting next to a folded link edits its visible text, as in a rich text editor, instead of removing hidden
 * markup and leaving a broken `[text`. Removing a link's last character removes the link.
 */
function deleteAtLinkEdge(forward: boolean): StateCommand {
  return ({ state, dispatch }) => {
    const { main } = state.selection;
    if (state.readOnly || state.selection.ranges.length > 1 || !main.empty) return false;
    const range = deletionAtLinkEdge(state, main.head, forward);
    if (!range) return false;
    if (range.from < range.to) dispatch(state.update({ changes: range, scrollIntoView: true, userEvent: 'delete' }));
    return true;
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
