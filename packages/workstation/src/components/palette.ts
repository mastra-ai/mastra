import { safeText } from '../conversation.js';
import type { Theme } from '../theme.js';
import { composer } from './chrome.js';
import { isKey } from './keys.js';
import { block, fitLine, paint } from './style.js';
import { TextField } from './text-field.js';

export interface PaletteItem {
  id: string;
  label: string;
  hint?: string;
  run: () => void;
}

/** Ctrl+K jump list: sections, environment scope, theme and help, filtered as you type. */
export class Palette {
  #cursor = 0;
  readonly #field: TextField;

  constructor(private readonly items: () => PaletteItem[]) {
    this.#field = new TextField({
      placeholder: 'Section, environment, theme, help',
      onChange: () => (this.#cursor = 0),
      onSubmit: () => this.#matches()[this.#selected()]?.run(),
    });
  }

  #matches(): PaletteItem[] {
    const query = this.#field.value.toLowerCase();
    return this.items().filter(item => `${item.label} ${item.hint ?? ''}`.toLowerCase().includes(query));
  }

  #selected(): number {
    return Math.min(this.#cursor, Math.max(0, this.#matches().length - 1));
  }

  handleKey(data: string): boolean {
    const matches = this.#matches();
    if (isKey(data, 'down')) return ((this.#cursor = Math.min(matches.length - 1, this.#selected() + 1)), true);
    if (isKey(data, 'up')) return ((this.#cursor = Math.max(0, this.#selected() - 1)), true);
    return this.#field.handleKey(data);
  }

  render(theme: Theme, width: number, height: number, active: boolean): string[] {
    const matches = this.#matches();
    const selected = this.#selected();
    const visible = Math.max(1, height - 5);
    const start = Math.max(0, selected - visible + 1);
    const rows = matches.slice(start, start + visible).map((item, index) => {
      const isSelected = start + index === selected;
      const text =
        paint(`${isSelected ? '▸ ' : '  '}${safeText(item.label)}`, {
          color: isSelected ? theme.accent : theme.text,
          background: isSelected ? theme.selectedBackground : undefined,
        }) + (item.hint ? paint(` ${safeText(item.hint)}`, { color: theme.muted }) : '');
      return fitLine(text, width);
    });
    if (!matches.length) rows.push(paint('Nothing matches.', { color: theme.muted }));
    return [
      paint('Go to', { color: theme.accent, bold: true }),
      ...composer(theme, width, active, this.#field.render(width - 4, active, theme)),
      ...block(rows, visible),
      paint('↑↓ select · Enter go · Esc close', { color: theme.muted }),
    ];
  }
}
