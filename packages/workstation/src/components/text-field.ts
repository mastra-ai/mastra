import { visibleWidth } from '@earendil-works/pi-tui';
import { safeText } from '../conversation.js';
import type { Theme } from '../theme.js';
import { isKey, textOf } from './keys.js';
import { paint } from './style.js';

/**
 * Single-line input that only ever consumes text and editing keys. Control and meta chords,
 * Escape, Tab, vertical arrows and paging are left to the workspace, so shortcuts never leak into a draft.
 */
export class TextField {
  #value = '';
  #cursor = 0;

  constructor(
    private readonly options: {
      placeholder?: string;
      /** Shows a dot for every character, for a secret. */
      mask?: boolean;
      onChange?: (value: string) => void;
      onSubmit: (value: string) => void;
    },
  ) {}

  get value(): string {
    return this.#value;
  }

  /** Replacing the value from outside (cleared after sending, restored after a failure) puts the cursor at the end. */
  set value(next: string) {
    this.#value = next;
    this.#cursor = [...next].length;
  }

  #edit(chars: string[], cursor: number) {
    this.#value = chars.join('');
    this.#cursor = cursor;
    this.options.onChange?.(this.#value);
  }

  handleKey(data: string): boolean {
    const chars = [...this.#value];
    const cursor = Math.min(this.#cursor, chars.length);
    if (isKey(data, 'enter')) {
      this.options.onSubmit(this.#value);
      return true;
    }
    if (isKey(data, 'left')) return ((this.#cursor = Math.max(0, cursor - 1)), true);
    if (isKey(data, 'right')) return ((this.#cursor = Math.min(chars.length, cursor + 1)), true);
    if (isKey(data, 'home')) return ((this.#cursor = 0), true);
    if (isKey(data, 'end')) return ((this.#cursor = chars.length), true);
    if (isKey(data, 'backspace')) {
      if (cursor > 0) this.#edit([...chars.slice(0, cursor - 1), ...chars.slice(cursor)], cursor - 1);
      return true;
    }
    if (isKey(data, 'delete')) {
      if (cursor < chars.length) this.#edit([...chars.slice(0, cursor), ...chars.slice(cursor + 1)], cursor);
      return true;
    }
    const raw = textOf(data);
    if (raw === undefined) return false;
    const text = [...safeText(raw.replace(/[\r\n\t]+/g, ' '))];
    if (text.length) this.#edit([...chars.slice(0, cursor), ...text, ...chars.slice(cursor)], cursor + text.length);
    return true;
  }

  /** One line, scrolled horizontally so the cursor stays visible. */
  render(width: number, focused: boolean, theme: Theme): string {
    if (width <= 0) return '';
    const chars = this.options.mask ? [...this.#value].map(() => '•') : [...this.#value];
    if (!chars.length) {
      const caret = focused ? paint(' ', { inverse: true }) : '';
      const placeholder = this.options.placeholder ?? '';
      return caret + paint(placeholder.slice(0, Math.max(0, width - (focused ? 1 : 0))), { color: theme.muted });
    }
    const cursor = Math.min(this.#cursor, chars.length);
    // Keep the cursor cell inside the visible window.
    let start = 0;
    while (start < cursor && visibleWidth(chars.slice(start, cursor + 1).join('') || ' ') > width) start++;
    let end = start;
    let used = 0;
    while (end < chars.length) {
      const cell = visibleWidth(chars[end]!);
      if (used + cell > width) break;
      used += cell;
      end++;
    }
    if (!focused) return paint(chars.slice(start, end).join(''), { color: theme.text });
    const before = chars.slice(start, cursor).join('');
    const at = chars[cursor] ?? ' ';
    const after = chars.slice(cursor + 1, Math.max(cursor + 1, end)).join('');
    const room = width - visibleWidth(before) - visibleWidth(at);
    let tail = '';
    for (const char of after) {
      if (visibleWidth(tail + char) > room) break;
      tail += char;
    }
    return paint(before, { color: theme.text }) + paint(at, { inverse: true }) + paint(tail, { color: theme.text });
  }
}
