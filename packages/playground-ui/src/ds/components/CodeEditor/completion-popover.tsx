import { completionStatus } from '@codemirror/autocomplete';
import { ViewPlugin, getTooltip, showTooltip } from '@codemirror/view';
import type { EditorView, ViewUpdate } from '@codemirror/view';
import { createPortal, flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { Popover, PopoverContent } from '@/ds/components/Popover';
import { MenuScrollArea } from '@/ds/primitives/menu-scroll-area';

/** Scrolls `row` into `viewport` by the least distance, clear of the viewport's scroll padding (its edge fades). */
function reveal(viewport: HTMLElement, row: Element) {
  const area = viewport.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  const style = getComputedStyle(viewport);
  const top = area.top + (Number.parseFloat(style.scrollPaddingTop) || 0);
  const bottom = area.bottom - (Number.parseFloat(style.scrollPaddingBottom) || 0);
  if (box.top < top) viewport.scrollTop -= top - box.top;
  else if (box.bottom > bottom) viewport.scrollTop += box.bottom - bottom;
}

/** The start of the text being completed, as a box for the positioner, read at the moment it measures. */
function anchorAt(view: EditorView, pos: number) {
  return {
    contextElement: view.scrollDOM,
    getBoundingClientRect: () => {
      const coords = view.coordsAtPos(Math.min(pos, view.state.doc.length));
      return coords ? new DOMRect(coords.left, coords.top, 0, coords.bottom - coords.top) : new DOMRect();
    },
  };
}

/**
 * CodeMirror keeps the suggestions: what they are, which one is highlighted, and every key that moves, takes or
 * closes them. Only where they are drawn moves. Each suggestion popup CodeMirror creates is lifted into a
 * playground-ui `Popover`, which places it beside the typed text and flips or shifts it at the viewport's edges, and
 * its list into a `MenuScrollArea`, the scrolling body of DropdownMenu. The popover never takes focus, so typing
 * carries on in the editor. CodeMirror's own handlers stay on its popup, so a click still takes a row; the list
 * no longer scrolls itself, so the highlighted row is brought into view here, and a scroll of the viewport is passed
 * on as the list's, which CodeMirror answers by placing or hiding the row's description.
 */
class CompletionPopover {
  private readonly root: Root = createRoot(document.createElement('div'));
  private tooltip: HTMLElement | null = null;
  private pos = -1;
  private viewport: HTMLElement | null = null;
  private body: HTMLElement | null = null;
  private highlighted: Element | null = null;

  constructor(private readonly view: EditorView) {}

  update(update: ViewUpdate) {
    // Measured, so CodeMirror's own update has drawn, replaced or removed its popup and list first.
    if (this.tooltip || completionStatus(update.state)) {
      this.view.requestMeasure({ key: this, read: () => null, write: () => this.sync() });
    }
  }

  destroy() {
    const { root } = this;
    // The editor can be torn down inside a React commit, where a root can't unmount synchronously.
    queueMicrotask(() => root.unmount());
  }

  private readonly forwardScroll = () => this.body?.firstElementChild?.dispatchEvent(new Event('scroll'));

  private sync() {
    const created = this.view.dom.querySelector<HTMLElement>(':scope > .cm-tooltip-autocomplete');
    const tooltip = created ?? (this.tooltip?.isConnected ? this.tooltip : null);
    const pos = tooltip ? this.anchorPos(tooltip) : -1;
    if (tooltip !== this.tooltip || pos !== this.pos) {
      if (tooltip !== this.tooltip) this.viewport = this.body = this.highlighted = null;
      this.tooltip = tooltip;
      this.pos = pos;
      flushSync(() => this.root.render(tooltip ? this.render(tooltip, pos) : null));
    }
    this.placeList();
  }

  private anchorPos(tooltip: HTMLElement) {
    const shown = this.view.state
      .facet(showTooltip)
      .find(shown => shown && getTooltip(this.view, shown)?.dom === tooltip);
    return shown?.pos ?? this.view.state.selection.main.head;
  }

  /** Moves the list CodeMirror last drew into the scroll area, and the highlighted row into view. */
  private placeList() {
    const list = this.tooltip?.querySelector(':scope > [role="listbox"]');
    if (list && this.body) this.body.replaceChildren(list);
    const highlighted = this.body?.querySelector('[aria-selected]') ?? null;
    if (highlighted && highlighted !== this.highlighted && this.viewport) reveal(this.viewport, highlighted);
    this.highlighted = highlighted;
  }

  private render(tooltip: HTMLElement, pos: number) {
    return (
      <Popover open>
        <PopoverContent
          // Inside the editor, so the editor's theme reaches the rows, and a dialog holding the editor holds it too.
          container={this.view.dom}
          anchor={anchorAt(this.view, pos)}
          side="bottom"
          align="start"
          initialFocus={false}
          finalFocus={false}
          role="presentation"
          className="flex max-h-(--spacing-dropdown) w-auto flex-col p-0 font-body text-menu text-muted-foreground"
          // Pressing a row or the scrollbar leaves the caret in the editor.
          onMouseDown={event => event.preventDefault()}
          ref={popup => {
            if (popup && tooltip.parentElement !== popup) popup.append(tooltip);
          }}
        >
          {createPortal(
            // Clips the rows to the popup's corners as they scroll. The description CodeMirror draws beside the
            // highlighted row is outside this box, so it isn't clipped.
            <div className="flex max-h-[inherit] min-h-0 flex-col overflow-hidden rounded-[inherit]">
              <MenuScrollArea
                viewportRef={viewport => {
                  this.viewport = viewport;
                  viewport?.addEventListener('scroll', this.forwardScroll, { passive: true });
                }}
              >
                <div
                  ref={body => {
                    this.body = body;
                    this.placeList();
                  }}
                />
              </MenuScrollArea>
            </div>,
            tooltip,
          )}
        </PopoverContent>
      </Popover>
    );
  }
}

export const completionPopover = ViewPlugin.fromClass(CompletionPopover);
