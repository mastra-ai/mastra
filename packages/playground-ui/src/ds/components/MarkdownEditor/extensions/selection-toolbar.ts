import { StateEffect, StateField } from '@codemirror/state';
import type { EditorState, Extension } from '@codemirror/state';
import { EditorView, showTooltip } from '@codemirror/view';
import type { Tooltip, TooltipView } from '@codemirror/view';
import { hiddenLinkAt } from './links';

type EditorTooltipSnapshot = { host: HTMLElement; view: EditorView; state: EditorState } | undefined;

/** A CodeMirror tooltip whose content React renders into `host` through a portal. */
export type EditorTooltip = {
  extension: Extension;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => EditorTooltipSnapshot;
};

export type SelectionToolbar = EditorTooltip;

/** Where the tooltip goes for this state, or undefined to hide it. */
type TooltipPlacement = (state: EditorState) => { pos: number; end?: number; above: boolean } | undefined;

const setFocused = StateEffect.define<boolean>();

const focused = StateField.define<boolean>({
  create: () => false,
  update: (value, transaction) =>
    transaction.effects.reduce((current, effect) => (effect.is(setFocused) ? effect.value : current), value),
});

// Phones open their own copy and paste menu above a selection, so the toolbar goes below it on touch screens.
const coarsePointer = () => matchMedia('(pointer: coarse)').matches;

const hostTheme = EditorView.theme({
  '.cm-tooltip.cm-md-toolbar': { border: 'none', backgroundColor: 'transparent' },
});

function createEditorTooltip(place: TooltipPlacement): EditorTooltip {
  let snapshot: EditorTooltipSnapshot;
  const listeners = new Set<() => void>();
  const publish = (next: EditorTooltipSnapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };

  const create = (view: EditorView): TooltipView => {
    const host = document.createElement('div');
    host.className = 'cm-md-toolbar';
    return {
      dom: host,
      offset: { x: 0, y: 6 },
      mount: () => publish({ host, view, state: view.state }),
      update: update => {
        if (update.docChanged || update.selectionSet) publish({ host, view, state: update.state });
      },
      destroy: () => publish(undefined),
    };
  };

  const tooltipFor = (state: EditorState, previous: Tooltip | null): Tooltip | null => {
    const placement = state.readOnly || !state.field(focused) ? undefined : place(state);
    if (!placement) return null;
    const { pos, end, above } = placement;
    if (previous?.pos === pos && previous.end === end && previous.above === above) return previous;
    return { pos, end, above, arrow: false, create };
  };

  const tooltip = StateField.define<Tooltip | null>({
    create: state => tooltipFor(state, null),
    update: (previous, transaction) => tooltipFor(transaction.state, previous),
    provide: field => showTooltip.from(field),
  });

  return {
    extension: [
      focused,
      EditorView.focusChangeEffect.of((_state, focusing) => setFocused.of(focusing)),
      tooltip,
      hostTheme,
    ],
    subscribe: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
  };
}

export const createSelectionToolbar = () =>
  createEditorTooltip(state => {
    const { from, to, empty } = state.selection.main;
    return empty ? undefined : { pos: from, end: to, above: !coarsePointer() };
  });

export const createLinkCard = () =>
  createEditorTooltip(state => {
    const { main } = state.selection;
    const link = main.empty ? hiddenLinkAt(state, main.head) : undefined;
    if (!link || main.head < link.textFrom || main.head > link.textTo) return undefined;
    return { pos: main.head, above: false };
  });
