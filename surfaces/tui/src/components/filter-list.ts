import { matchesKey, SelectList } from '@earendil-works/pi-tui';
import type { Component, SelectItem } from '@earendil-works/pi-tui';

import { getSelectListTheme, theme } from '../theme';

/**
 * A select list narrowed by typing: rows stay when their label or description contains every typed word.
 * Arrows, enter and esc go to the list; backspace on an empty query also counts as esc.
 */
export class FilterList implements Component {
  query = '';
  onSelect?: (item: SelectItem) => void;
  onCancel?: () => void;
  private list: SelectList;
  private empty = false;

  constructor(
    readonly items: SelectItem[],
    initial?: string,
  ) {
    this.list = this.build(items);
    const index = items.findIndex(item => item.value === initial);
    if (index > 0) this.list.setSelectedIndex(index);
  }

  private build(items: SelectItem[]) {
    const list = new SelectList(items, Math.max(1, Math.min(this.items.length, 10)), getSelectListTheme());
    list.onSelect = item => this.onSelect?.(item);
    list.onCancel = () => this.onCancel?.();
    return list;
  }

  setQuery(query: string) {
    this.query = query;
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const matches = this.items.filter(item => {
      const text = `${item.label} ${item.description ?? ''}`.toLowerCase();
      return words.every(word => text.includes(word));
    });
    this.empty = matches.length === 0;
    this.list = this.build(matches);
  }

  selected() {
    return this.list.getSelectedItem();
  }

  handleInput(data: string) {
    if (matchesKey(data, 'backspace')) {
      if (!this.query) return this.list.handleInput('\x1b');
      return this.setQuery([...this.query].slice(0, -1).join(''));
    }
    if (!/[\x00-\x1f\x7f]/.test(data) && (this.query || data.trim())) return this.setQuery(this.query + data);
    this.list.handleInput(data);
  }

  invalidate() {
    this.list.invalidate();
  }

  render(width: number) {
    if (this.empty) return [`  ${theme.fg('dim', `No matches for "${this.query}"`)}`];
    return this.list.render(width);
  }
}
