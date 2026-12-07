import { CURSOR_MARKER, Input, matchesKey, truncateToWidth } from '@earendil-works/pi-tui';
import type { Component, Focusable } from '@earendil-works/pi-tui';

import { theme } from '../theme';
import { FilterList } from './filter-list';
import { fadePanel, keyHint } from './surface';

/** Same shade as the prompt panel. */
const PANEL_STEP = 1.5;

const caret = () => `${CURSOR_MARKER}\x1b[7m \x1b[27m`;

/** Lowercases a title's first letter so it reads as a placeholder ("Select model" → "select model"). */
const placeholder = (title: string) => (/^[A-Z][a-z]/.test(title) ? title[0]!.toLowerCase() + title.slice(1) : title);

/**
 * A menu drawn in the prompt's place, like Mastra Code's prompt slot: the title is the search placeholder,
 * typing filters the list, and key hints sit under it.
 */
export class PromptMenu implements Component, Focusable {
  focused = false;
  private readonly list: FilterList;
  /** Set for multi-select menus: space (or tab while filtering) toggles the row, enter saves. */
  onToggle?: (value: string) => string;

  constructor(
    private readonly title: string,
    items: { value: string; label: string; description?: string }[],
    onDone: (value: string | undefined) => void,
    initial?: string,
  ) {
    this.list = new FilterList(items, initial);
    this.list.onSelect = item => onDone(item.value);
    this.list.onCancel = () => onDone(undefined);
  }

  handleInput(data: string) {
    if (this.onToggle && (matchesKey(data, 'tab') || (data === ' ' && !this.list.query))) {
      const item = this.list.selected();
      if (item) {
        item.label = this.onToggle(item.value);
        this.list.invalidate();
      }
      return;
    }
    this.list.handleInput(data);
  }

  invalidate() {
    this.list.invalidate();
  }

  render(width: number) {
    const { query } = this.list;
    const search = query ? theme.fg('text', query) + caret() : caret() + theme.fg('dim', placeholder(this.title));
    const rows = [
      ` ${theme.fg('dim', '›')} ${search}`,
      '',
      ...this.list.render(Math.max(1, width - 1)).map(line => ` ${line}`),
      '',
      ` ${(this.onToggle
        ? [
            keyHint('↑↓', 'browse'),
            keyHint(query ? 'tab' : 'space', 'toggle'),
            keyHint('enter', 'save'),
            keyHint('esc', 'cancel'),
          ]
        : [keyHint('↑↓', 'browse'), keyHint('enter', 'choose'), keyHint('esc', 'back')]
      ).join('  ')}`,
    ];
    return fadePanel(
      rows.map(line => truncateToWidth(line, width, '')),
      width,
      PANEL_STEP,
    );
  }
}

/** A one-line question drawn in the prompt's place; the title reads as its heading. */
export class PromptQuestion implements Component, Focusable {
  readonly input = new Input();

  constructor(
    private readonly title: string,
    initial: string,
    onDone: (value: string | undefined) => void,
  ) {
    this.input.setValue(initial);
    // `setValue` leaves the cursor at 0; start at the end so backspace edits the prefilled text.
    this.input.handleInput('\x1b[F');
    this.input.onSubmit = value => onDone(value);
    this.input.onEscape = () => onDone(undefined);
  }

  get focused() {
    return this.input.focused;
  }

  set focused(value: boolean) {
    this.input.focused = value;
  }

  handleInput(data: string) {
    this.input.handleInput(data);
  }

  invalidate() {
    this.input.invalidate();
  }

  render(width: number) {
    const rows = [
      ` ${theme.fg('text', this.title)}`,
      '',
      ...this.input.render(Math.max(1, width - 2)).map(line => ` ${line}`),
      '',
      ` ${[keyHint('enter', 'save'), keyHint('esc', 'cancel')].join('  ')}`,
    ];
    return fadePanel(
      rows.map(line => truncateToWidth(line, width, '')),
      width,
      PANEL_STEP,
    );
  }
}
