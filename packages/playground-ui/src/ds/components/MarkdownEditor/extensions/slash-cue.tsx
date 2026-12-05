import { startCompletion } from '@codemirror/autocomplete';
import { Decoration, ViewPlugin, WidgetType } from '@codemirror/view';
import type { DecorationSet, EditorView, ViewUpdate } from '@codemirror/view';
import { lineHoldsBlocks } from './blocks';
import { renderOnce } from './static-markup';
import { Kbd } from '@/ds/components/Kbd/kbd';
import { controlStateColorTransition } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

function openSlashMenu(view: EditorView) {
  const { head } = view.state.selection.main;
  view.dispatch({ changes: { from: head, insert: '/' }, selection: { anchor: head + 1 }, userEvent: 'input.type' });
  startCompletion(view);
}

let cueText: HTMLElement | undefined;

// The `/` drops the key's raised rim for a flat fill: it names a key to type, not a control to press. The fill
// steps up with the cue's hover so it doesn't sink into it.
const renderCueText = () =>
  renderOnce(
    <>
      Type{' '}
      <Kbd size="xs" className="bg-fill shadow-none group-hover/cue:bg-fill-hover">
        /
      </Kbd>{' '}
      for blocks
    </>,
  );

const cloneChildren = (template: HTMLElement) => [...template.childNodes].map(node => node.cloneNode(true));

class SlashCue extends WidgetType {
  eq() {
    return true;
  }

  toDOM(view: EditorView) {
    // A button for the pointer only: Tab indents in the editor, and the cue lives only while the caret is on its
    // line, so a tab stop could never be reached. The keyboard's way in is the `/` the cue names.
    const cue = document.createElement('button');
    cue.type = 'button';
    cue.tabIndex = -1;
    cue.className = cn(
      'cm-md-slash-cue group/cue -mx-1 cursor-pointer rounded-md px-1 text-placeholder hover:bg-fill-subtle hover:text-muted-foreground',
      controlStateColorTransition,
    );
    cue.addEventListener('mousedown', event => {
      event.preventDefault();
      openSlashMenu(view);
    });
    if (cueText) cue.append(...cloneChildren(cueText));
    // A controlled value change can create the first cue inside a React effect, where React can't render the
    // template, so the first one renders a microtask later.
    else {
      queueMicrotask(() => {
        cueText ??= renderCueText();
        if (cueText) cue.append(...cloneChildren(cueText));
      });
    }
    return cue;
  }
}

const cue = Decoration.widget({ widget: new SlashCue(), side: 1 });

/** Only the caret's own empty line gets the cue: a hint on every empty line is the clutter Dropbox Paper had to pull. */
function cueDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  const { main } = state.selection;
  if (!view.hasFocus || state.readOnly || state.selection.ranges.length > 1 || !main.empty) return Decoration.none;
  const line = state.doc.lineAt(main.head);
  if (line.length > 0 || !lineHoldsBlocks(state, line)) return Decoration.none;
  return Decoration.set(cue.range(line.from));
}

export const slashCue = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = cueDecorations(view);
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.focusChanged) {
        this.decorations = cueDecorations(update.view);
      }
    }
  },
  { decorations: plugin => plugin.decorations },
);
