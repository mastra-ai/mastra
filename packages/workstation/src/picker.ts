import { stateView } from './components/chrome.js';
import type { ViewState } from './components/chrome.js';
import { isKey } from './components/keys.js';
import { block, fitLine, paint } from './components/style.js';
import { TextField } from './components/text-field.js';
import { safeText } from './conversation.js';
import { fit } from './format.js';
import type { Theme } from './theme.js';

export interface Choice {
  id: string;
  name: string;
  description?: string;
}

/** A filterable list with a command line: typing filters, `/word` runs a command. */
export class Picker {
  items: Choice[] = [];
  notice: string;
  /** Shown instead of the list while loading, or when the list is empty, refused or failed. */
  state?: ViewState;
  #cursor = 0;
  readonly #field: TextField;
  readonly #handlers: { onSelect: (choice: Choice) => void; onCommand: (value: string) => void };
  /** Where the last render put the visible choices, so clicks can land on them. */
  #layout?: { top: number; start: number; count: number };

  constructor(
    private readonly title: string,
    /** The keys this list answers to, shown under it. */
    private readonly keys: string,
    notice: string,
    handlers: { onSelect: (choice: Choice) => void; onCommand: (value: string) => void },
  ) {
    this.notice = notice;
    this.#handlers = handlers;
    this.#field = new TextField({
      onChange: () => (this.#cursor = 0),
      onSubmit: value => {
        if (value.startsWith('/')) {
          this.#field.value = '';
          handlers.onCommand(value);
        } else {
          const match = this.#matches()[this.#selected()];
          if (match) handlers.onSelect(match);
        }
      },
    });
  }

  /** Starts over with an empty filter, as when the list is opened afresh. */
  clear(): void {
    this.#field.value = '';
    this.#cursor = 0;
  }

  /** The highlighted choice, if any match the filter. */
  get current(): Choice | undefined {
    return this.#matches()[this.#selected()];
  }

  #matches(): Choice[] {
    const query = this.#field.value;
    if (query.startsWith('/')) return this.items;
    return this.items.filter(item => `${item.name} ${item.id}`.toLowerCase().includes(query.toLowerCase()));
  }

  #selected(): number {
    return Math.min(this.#cursor, Math.max(0, this.#matches().length - 1));
  }

  /** True while something is typed in the filter. */
  get filtering(): boolean {
    return this.#field.value !== '';
  }

  handleKey(data: string): boolean {
    const matches = this.#matches();
    if (isKey(data, 'down')) return ((this.#cursor = Math.min(this.#selected() + 1, matches.length - 1)), true);
    if (isKey(data, 'up')) return ((this.#cursor = Math.max(0, this.#selected() - 1)), true);
    // With nothing typed yet, digits are the section shortcuts, not filter text.
    if (!this.#field.value && /^[0-9]$/.test(data)) return false;
    return this.#field.handleKey(data);
  }

  /** A click selects the choice under it; a second click on the selected one opens it. */
  click(row: number): boolean {
    const layout = this.#layout;
    if (!layout || row < layout.top || row >= layout.top + layout.count) return false;
    const index = layout.start + (row - layout.top);
    const match = this.#matches()[index];
    if (!match) return false;
    if (index === this.#selected()) this.#handlers.onSelect(match);
    else this.#cursor = index;
    return true;
  }

  wheel(direction: 1 | -1): boolean {
    return this.handleKey(direction === 1 ? '\x1b[B' : '\x1b[A');
  }

  render(theme: Theme, width: number, height: number, active: boolean): string[] {
    const matches = this.#matches();
    const selected = this.#selected();
    const listHeight = Math.max(1, height - 5);
    const visibleCount = Math.max(1, listHeight);
    const start = Math.max(0, selected - visibleCount + 1);
    const body: string[] = [];
    if (this.state && !(this.state.kind === 'loading' && this.items.length > 0))
      body.push(...stateView(theme, width, this.state));
    const nameWidth = Math.min(28, Math.max(12, ...matches.map(item => item.name.length)));
    this.#layout = { top: 3 + body.length, start, count: Math.max(0, Math.min(visibleCount, matches.length - start)) };
    if (this.items.length > 0)
      matches.slice(start, start + visibleCount).forEach((item, index) => {
        const isSelected = start + index === selected;
        const background = isSelected && active ? theme.selectedBackground : undefined;
        body.push(
          fitLine(
            paint(`${isSelected ? '▸ ' : '  '}${fit(safeText(item.name), nameWidth)}`, {
              color: isSelected ? theme.accent : theme.text,
              background,
              bold: isSelected,
            }) + paint(`  ${safeText(item.description || item.id)}`, { color: theme.muted, background }),
            width,
          ),
        );
      });
    if (this.items.length > 0 && matches.length === 0)
      body.push(paint(fitLine(`No matches for “${safeText(this.#field.value)}”.`, width), { color: theme.muted }));
    // The line only exists while something is typed; there is no standing input chrome.
    const filter = this.#field.value
      ? ` ${paint('› ', { color: active ? theme.accent : theme.muted })}${fitLine(
          this.#field.render(width - 14, active, theme) +
            (this.#field.value.startsWith('/')
              ? ''
              : paint(`  ${matches.length} of ${this.items.length}`, { color: theme.muted })),
          width - 4,
        )}`
      : '';
    return [
      paint(fitLine(this.items.length ? `${this.title} · ${this.items.length}` : this.title, width), {
        color: theme.text,
        bold: true,
      }),
      paint(fitLine(safeText(this.notice), width), { color: theme.muted }),
      '',
      ...block(body, listHeight),
      filter,
      paint(fitLine(this.keys, width), { color: theme.muted }),
    ];
  }
}
