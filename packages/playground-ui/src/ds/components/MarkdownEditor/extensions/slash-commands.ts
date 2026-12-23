import { completionStatus } from '@codemirror/autocomplete';
import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import { markdownLanguage } from '@codemirror/lang-markdown';
import { MapMode } from '@codemirror/state';
import type { EditorState } from '@codemirror/state';
import { ViewPlugin } from '@codemirror/view';
import type { EditorView, ViewUpdate } from '@codemirror/view';
import { blockMarksEnd } from './block-marks';
import { blockAtSlash, blocks, lineHoldsBlocks } from './blocks';
import type { Block } from './blocks';

const slashQuery = /\/[^\s/]*$/;

/** A slash that starts a line's text: after nothing but spaces, or right after the hidden `## `, `> ` or `- `. */
function slashBefore(state: EditorState, pos: number) {
  const line = state.doc.lineAt(pos);
  const match = slashQuery.exec(state.sliceDoc(line.from, pos));
  if (!match) return undefined;
  const from = line.from + match.index;
  const plainLine = line.text.slice(0, match.index).trim() === '';
  if (!plainLine && blockMarksEnd(state, line) !== from) return undefined;
  return { line, from, plainLine };
}

/** Escape closes the menu for that slash until it is deleted or the caret leaves its line, so a literal `/path` stays text. */
const dismissedSlash = ViewPlugin.fromClass(
  class {
    at: number | undefined;

    update(update: ViewUpdate) {
      const { state } = update;
      if (this.at !== undefined && update.docChanged) {
        this.at = update.changes.mapPos(this.at, 1, MapMode.TrackDel) ?? undefined;
      }
      const head = state.selection.main.head;
      if (
        this.at !== undefined &&
        (state.sliceDoc(this.at, this.at + 1) !== '/' || state.doc.lineAt(head).from !== state.doc.lineAt(this.at).from)
      ) {
        this.at = undefined;
      }
      if (!update.docChanged && completionStatus(update.startState) === 'active' && completionStatus(state) === null) {
        this.at = slashBefore(state, head)?.from ?? this.at;
      }
    }
  },
);

const words = (block: Block) => [
  ...block.label.toLowerCase().split(' '),
  block.label.toLowerCase().replace(/ /g, ''),
  ...block.terms,
];

function rank(block: Block, query: string) {
  if (query === '') return 1;
  const candidates = words(block);
  if (candidates.includes(query)) return 2;
  return candidates.some(word => word.startsWith(query)) ? 1 : 0;
}

const option = (block: Block): Completion => ({
  label: block.label,
  detail: block.markdown || undefined,
  type: block.id,
  apply: (view: EditorView, _completion: Completion, from: number, to: number) => {
    view.dispatch({
      ...blockAtSlash(view.state, block, from - 1, to),
      scrollIntoView: true,
      userEvent: 'input.complete',
    });
  },
});

function slashCompletions(context: CompletionContext): CompletionResult | null {
  const { state, pos } = context;
  if (state.readOnly) return null;
  const slash = slashBefore(state, pos);
  if (!slash || !lineHoldsBlocks(state, slash.line)) return null;
  if (context.view?.plugin(dismissedSlash)?.at === slash.from) return null;

  const query = state.sliceDoc(slash.from + 1, pos).toLowerCase();
  const emptyLine = slash.plainLine && state.sliceDoc(pos, slash.line.to).trim() === '';
  const matches = blocks
    .filter(block => emptyLine || block.kind === 'line')
    .map((block, index) => ({ block, index, score: rank(block, query) }))
    .filter(match => match.score > 0)
    .toSorted((a, b) => b.score - a.score || a.index - b.index);
  if (matches.length === 0) return null;

  return {
    from: slash.from + 1,
    options: matches.map(match => option(match.block)),
    filter: false,
  };
}

export const slashCommands = [markdownLanguage.data.of({ autocomplete: slashCompletions }), dismissedSlash];
