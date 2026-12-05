import { completionStatus } from '@codemirror/autocomplete';
import { ViewPlugin } from '@codemirror/view';
import type { EditorView, ViewUpdate } from '@codemirror/view';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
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

/**
 * CodeMirror scrolls its suggestion list natively, inside the popup's padding, so scrolled rows were cut flat
 * against the rounded edge. This moves each list CodeMirror draws into a `MenuScrollArea`, the scrolling body of
 * DropdownMenu: the padding scrolls with the rows, and the scrollbar and edge fades match every other menu. The list
 * no longer scrolls itself, so the keyboard-highlighted row is brought into view here, and a scroll of the viewport
 * is passed on as the list's, which CodeMirror answers by placing or hiding the highlighted row's description.
 */
class CompletionScrollArea {
  private popup: HTMLElement | null = null;
  private root: Root | null = null;
  private viewport: HTMLElement | null = null;
  private body: HTMLElement | null = null;
  private highlighted: Element | null = null;

  constructor(private readonly view: EditorView) {}

  update(update: ViewUpdate) {
    // Measured, so CodeMirror's own update has drawn, replaced or removed the popup and its list first.
    if (this.popup || completionStatus(update.state)) {
      this.view.requestMeasure({ key: this, read: () => null, write: () => this.sync() });
    }
  }

  destroy() {
    this.unmount();
  }

  private readonly forwardScroll = () => this.body?.firstElementChild?.dispatchEvent(new Event('scroll'));

  private sync() {
    const popup = this.view.dom.querySelector<HTMLElement>(':scope > .cm-tooltip-autocomplete');
    if (popup !== this.popup) this.mount(popup);
    const list = popup?.querySelector(':scope > [role="listbox"]');
    if (list) this.body?.replaceChildren(list);
    const highlighted = this.body?.querySelector('[aria-selected]') ?? null;
    if (highlighted && highlighted !== this.highlighted && this.viewport) reveal(this.viewport, highlighted);
    this.highlighted = highlighted;
  }

  private mount(popup: HTMLElement | null) {
    this.unmount();
    this.popup = popup;
    if (!popup) return;
    const host = document.createElement('div');
    host.className = 'flex max-h-[inherit] min-h-0 flex-col';
    // Pressing the scrollbar leaves the caret in the editor, as pressing CodeMirror's own list does.
    host.addEventListener('mousedown', event => event.preventDefault());
    popup.prepend(host);
    const root = createRoot(host);
    this.root = root;
    flushSync(() =>
      root.render(
        <MenuScrollArea
          viewportRef={viewport => {
            this.viewport = viewport;
            viewport?.addEventListener('scroll', this.forwardScroll, { passive: true });
          }}
        >
          <div
            ref={body => {
              this.body = body;
            }}
          />
        </MenuScrollArea>,
      ),
    );
  }

  private unmount() {
    const { root } = this;
    this.root = this.viewport = this.body = this.highlighted = null;
    this.popup = null;
    // The editor can be torn down inside a React commit, where a root can't unmount synchronously.
    if (root) queueMicrotask(() => root.unmount());
  }
}

export const completionScrollArea = ViewPlugin.fromClass(CompletionScrollArea);
