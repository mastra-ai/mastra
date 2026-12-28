import { visibleWidth } from '@earendil-works/pi-tui';
import { safeText } from '../conversation.js';
import type { Theme } from '../theme.js';
import { composer } from './chrome.js';
import { isKey } from './keys.js';
import { block, fitLine, paint } from './style.js';
import { TextField } from './text-field.js';

/** Labels longer than this push their hint out of the column instead of widening it. */
const MAX_LABEL = 32;

export interface PaletteItem {
  id: string;
  label: string;
  hint?: string;
  run: () => void;
}

/**
 * Ctrl+K jump list: sections, agents, environment scope, theme and help, filtered as you type. It
 * opens on `last`, the item last run from where it was opened, so Enter repeats that jump. Ctrl+P
 * uses the same list, titled for project search.
 */
export class Palette {
  #cursor = 0;
  /** The item the cursor is on, so a list that changes under it (an agent loading) keeps it there. */
  #key: string | undefined;
  readonly #field: TextField;

  constructor(
    private readonly items: () => PaletteItem[],
    last?: string,
    onRun?: (item: PaletteItem) => void,
    private readonly labels: { title: string; placeholder: string } = {
      title: 'Go to',
      placeholder: 'Section, agent, environment, project, theme, help',
    },
  ) {
    this.#cursor = Math.max(
      0,
      items().findIndex(item => item.id === last),
    );
    this.#key = items()[this.#cursor]?.id;
    this.#field = new TextField({
      placeholder: labels.placeholder,
      onChange: () => {
        this.#cursor = 0;
        this.#key = undefined;
      },
      onSubmit: () => {
        const matches = this.#matches();
        const item = matches[this.#selected(matches)];
        if (!item) return;
        onRun?.(item);
        item.run();
      },
    });
  }

  #matches(): PaletteItem[] {
    const query = this.#field.value.toLowerCase();
    return this.items().filter(item => `${item.label} ${item.hint ?? ''}`.toLowerCase().includes(query));
  }

  /** The selected match: the remembered item wherever it now sits, else the cursor's row. */
  #selected(matches = this.#matches()): number {
    const at = this.#key === undefined ? -1 : matches.findIndex(item => item.id === this.#key);
    if (at >= 0) return (this.#cursor = at);
    return Math.min(this.#cursor, Math.max(0, matches.length - 1));
  }

  #select(matches: PaletteItem[], index: number): true {
    this.#cursor = index;
    this.#key = matches[index]?.id;
    return true;
  }

  handleKey(data: string): boolean {
    const matches = this.#matches();
    if (isKey(data, 'down'))
      return this.#select(matches, Math.max(0, Math.min(matches.length - 1, this.#selected(matches) + 1)));
    if (isKey(data, 'up')) return this.#select(matches, Math.max(0, this.#selected(matches) - 1));
    return this.#field.handleKey(data);
  }

  render(theme: Theme, width: number, height: number, active: boolean): string[] {
    const matches = this.#matches();
    const selected = this.#selected(matches);
    const visible = Math.max(1, height - 5);
    const start = Math.max(0, selected - visible + 1);
    const shown = matches.slice(start, start + visible);
    // Hints line up in a column after the longest label shown, so a label never reads into its hint.
    const column = Math.min(MAX_LABEL, Math.max(0, ...shown.map(item => visibleWidth(safeText(item.label)))));
    const rows = shown.map((item, index) => {
      const isSelected = start + index === selected;
      const label = safeText(item.label);
      const text =
        paint(`${isSelected ? '▸ ' : '  '}${label}${' '.repeat(Math.max(0, column - visibleWidth(label)))}`, {
          color: isSelected ? theme.accent : theme.text,
          background: isSelected ? theme.selectedBackground : undefined,
        }) + (item.hint ? paint(`  ${safeText(item.hint)}`, { color: theme.muted }) : '');
      return fitLine(text, width);
    });
    if (!matches.length) rows.push(paint('Nothing matches.', { color: theme.muted }));
    return [
      paint(this.labels.title, { color: theme.accent, bold: true }),
      ...composer(theme, width, active, this.#field.render(width - 4, active, theme)),
      ...block(rows, visible),
      paint('↑↓ select · Enter go · Esc close', { color: theme.muted }),
    ];
  }
}
