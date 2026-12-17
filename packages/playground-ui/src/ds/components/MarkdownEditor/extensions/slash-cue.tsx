import { startCompletion } from '@codemirror/autocomplete';
import { Decoration, ViewPlugin, WidgetType } from '@codemirror/view';
import type { DecorationSet, EditorView, ViewUpdate } from '@codemirror/view';
import { lineHoldsBlocks } from './blocks';
import { renderOnce } from './static-markup';
import { controlStateColorTransition } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

function openSlashMenu(view: EditorView) {
  const { head } = view.state.selection.main;
  view.dispatch({ changes: { from: head, insert: '/' }, selection: { anchor: head + 1 }, userEvent: 'input.type' });
  startCompletion(view);
}

let cueText: HTMLElement | undefined;

// The `/` is drawn: a typed slash hangs below the baseline and sat low and off-centre in its chip. Lucide's `Slash`
// runs corner to corner and reads as a strike, and the breadcrumb's `SlashIcon` is a hairline padded for a separator,
// so this is one stroke at a typed slash's slope, in the icons' line weight. It is a capital's height, and the chip's
// baseline is its foot, so lowering the chip by half the icon less half a capital centres it on the text's capitals.
// A flat fill, not the key's raised rim, since it names a key to type rather than a control to press; the fill steps
// up with the cue's hover so it doesn't sink into it. The hidden `/` keeps it in the button's name.
const renderCueText = () =>
  renderOnce(
    <>
      Type{' '}
      <kbd className="inline-flex size-4 items-center justify-center rounded bg-fill align-[calc(0.5cap-0.375rem)] group-hover/cue:bg-fill-hover">
        <svg
          aria-hidden
          viewBox="0 0 24 24"
          className="size-3 fill-none stroke-current [stroke-width:var(--icon-stroke-width)]"
        >
          <path d="M15.5 3 8.5 21" strokeLinecap="round" />
        </svg>
        <span className="sr-only">/</span>
      </kbd>{' '}
      for blocks
    </>,
  );

const cloneChildren = (template: HTMLElement) => [...template.childNodes].map(node => node.cloneNode(true));

class SlashCue extends WidgetType {
  eq() {
    return true;
  }

  toDOM(view: EditorView) {
    // A button for the pointer only: the cue lives only while the caret is on its line, so focus leaving the editor
    // for it would take the cue away. The keyboard's way in is the `/` the cue names.
    const cue = document.createElement('button');
    cue.type = 'button';
    cue.tabIndex = -1;
    // The hover fill bleeds past the text on both sides from a pseudo-element, so the button's own box starts where
    // the line's text does: CodeMirror draws the caret against that box, and a negative margin pulled the caret off
    // the text's left edge. It grows in from 96% as it fades in; with reduced motion it only fades.
    cue.className = cn(
      'cm-md-slash-cue group/cue relative isolate cursor-pointer text-placeholder hover:text-muted-foreground',
      'before:absolute before:-inset-x-1 before:inset-y-0 before:-z-10 before:rounded-md before:bg-fill-subtle',
      'before:scale-96 before:opacity-0 hover:before:scale-100 hover:before:opacity-100 motion-reduce:before:scale-100',
      'before:transition-[scale,opacity] before:duration-150 before:ease-out',
      controlStateColorTransition,
    );
    // Pressing it leaves the caret on its line; the menu opens on click, so any activation of the button counts.
    cue.addEventListener('mousedown', event => event.preventDefault());
    cue.addEventListener('click', () => openSlashMenu(view));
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

  // CodeMirror draws the caret from this box, and a button is as tall as the line, so the caret on the cue's line
  // ran from the line's top to its bottom. The cue's own text has the glyph box any other line's text has.
  coordsAt(dom: HTMLElement) {
    const text = dom.firstChild;
    if (text?.nodeType !== Node.TEXT_NODE) return null;
    const range = document.createRange();
    range.selectNodeContents(text);
    const glyphs = range.getBoundingClientRect();
    const { left } = dom.getBoundingClientRect();
    return { left, right: left, top: glyphs.top, bottom: glyphs.bottom };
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
