import { visibleWidth } from '@earendil-works/pi-tui';
import { safeText } from '../conversation.js';
import type { Theme } from '../theme.js';
import { isKey, textOf } from './keys.js';
import { paint } from './style.js';

/**
 * Multi-line input. Enter starts a new line; like the single-line field it leaves Escape, Tab,
 * paging and every control chord to its owner, so finishing an edit is the owner's key.
 *
 * With `onSubmit` it is a prompt, as in Mastra Code: Enter sends; Shift+Enter, Alt+Enter or Ctrl+J
 * start a new line.
 */
export class TextArea {
  #lines: string[][] = [[]];
  #row = 0;
  #column = 0;

  constructor(
    private readonly options: {
      placeholder?: string;
      onChange?: (value: string) => void;
      onSubmit?: (value: string) => void;
    } = {},
  ) {}

  get value(): string {
    return this.#lines.map(line => line.join('')).join('\n');
  }

  set value(next: string) {
    this.#lines = next.split('\n').map(line => [...line]);
    this.#row = this.#lines.length - 1;
    this.#column = this.#lines[this.#row]!.length;
  }

  #changed() {
    this.options.onChange?.(this.value);
  }

  #insert(text: string) {
    const [first = '', ...rest] = safeText(text.replace(/\r\n?/g, '\n').replace(/\t/g, '  ')).split('\n');
    const line = this.#lines[this.#row]!;
    const tail = line.slice(this.#column);
    line.splice(this.#column, line.length - this.#column, ...first);
    if (!rest.length) {
      this.#column += [...first].length;
      line.push(...tail);
    } else {
      const added = rest.map(part => [...part]);
      const last = added.at(-1)!;
      this.#column = last.length;
      last.push(...tail);
      this.#lines.splice(this.#row + 1, 0, ...added);
      this.#row += added.length;
    }
    this.#changed();
  }

  handleKey(data: string): boolean {
    const line = this.#lines[this.#row]!;
    this.#column = Math.min(this.#column, line.length);
    const { onSubmit } = this.options;
    // Ctrl+J arrives as a bare line feed, which also matches Enter.
    if (onSubmit && data !== '\n' && isKey(data, 'enter')) return (onSubmit(this.value), true);
    if (isKey(data, 'enter') || isKey(data, 'shift+enter') || isKey(data, 'alt+enter'))
      return (this.#insert('\n'), true);
    if (isKey(data, 'left')) {
      if (this.#column > 0) this.#column--;
      else if (this.#row > 0) this.#column = this.#lines[--this.#row]!.length;
      return true;
    }
    if (isKey(data, 'right')) {
      if (this.#column < line.length) this.#column++;
      else if (this.#row < this.#lines.length - 1) (this.#row++, (this.#column = 0));
      return true;
    }
    if (isKey(data, 'up')) return (this.#row > 0 && this.#row--, true);
    if (isKey(data, 'down')) return (this.#row < this.#lines.length - 1 && this.#row++, true);
    if (isKey(data, 'home')) return ((this.#column = 0), true);
    if (isKey(data, 'end')) return ((this.#column = line.length), true);
    if (isKey(data, 'backspace')) {
      if (this.#column > 0) line.splice(--this.#column, 1);
      else if (this.#row > 0) {
        const previous = this.#lines[this.#row - 1]!;
        this.#column = previous.length;
        previous.push(...line);
        this.#lines.splice(this.#row--, 1);
      } else return true;
      this.#changed();
      return true;
    }
    if (isKey(data, 'delete')) {
      if (this.#column < line.length) line.splice(this.#column, 1);
      else if (this.#row < this.#lines.length - 1) line.push(...this.#lines.splice(this.#row + 1, 1)[0]!);
      else return true;
      this.#changed();
      return true;
    }
    const text = textOf(data);
    if (text === undefined) return false;
    this.#insert(text);
    return true;
  }

  /** Wrapped lines, scrolled so the cursor's row stays in view. */
  render(width: number, height: number, focused: boolean, theme: Theme): string[] {
    if (width <= 0 || height <= 0) return [];
    if (this.#lines.length === 1 && !this.#lines[0]!.length)
      return [
        (focused ? paint(' ', { inverse: true }) : '') +
          paint((this.options.placeholder ?? '').slice(0, width - 1), { color: theme.muted }),
      ];
    const rows: string[] = [];
    let cursorRow = 0;
    this.#lines.forEach((chars, index) => {
      const column = Math.min(this.#column, chars.length);
      let start = 0;
      do {
        let end = start;
        let used = 0;
        while (end < chars.length && used + visibleWidth(chars[end]!) <= width - 1) used += visibleWidth(chars[end++]!);
        if (end === start && end < chars.length) end++;
        const holdsCursor = index === this.#row && column >= start && (column < end || end === chars.length);
        if (holdsCursor) cursorRow = rows.length;
        const before = chars.slice(start, holdsCursor ? column : end).join('');
        if (!holdsCursor || !focused) rows.push(paint(chars.slice(start, end).join(''), { color: theme.text }));
        else
          rows.push(
            paint(before, { color: theme.text }) +
              paint(chars[column] ?? ' ', { inverse: true }) +
              paint(chars.slice(column + 1, end).join(''), { color: theme.text }),
          );
        start = end;
      } while (start < chars.length);
    });
    const top = Math.max(0, Math.min(cursorRow - height + 1, rows.length - height));
    return rows.slice(top, top + height);
  }
}
