import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import chalk from 'chalk';

export interface Style {
  color?: string;
  background?: string;
  bold?: boolean;
  inverse?: boolean;
}

/** Colors text with a theme token. Text passed in must already be terminal-safe. */
export function paint(text: string, style: Style = {}): string {
  if (!text) return '';
  let painter = chalk;
  if (style.color) painter = painter.hex(style.color);
  if (style.background) painter = painter.bgHex(style.background);
  if (style.bold) painter = painter.bold;
  if (style.inverse) painter = painter.inverse;
  return painter === chalk ? text : painter(text);
}

/** Truncates to `width` columns with an ellipsis; `pad` fills the rest with spaces. */
export function fitLine(line: string, width: number, pad = false): string {
  if (width <= 0) return '';
  // The width math counts a tab as 3 columns and a terminal moves it up to 8: a stray one would
  // overflow, wrap and scroll the screen.
  return truncateToWidth(line.includes('\t') ? line.replace(/\t/g, '   ') : line, width, '…', pad);
}

/** Keeps the end of a line instead of the start, like a path shown from the right. */
export function fitStart(text: string, width: number): string {
  if (width <= 0) return '';
  if (visibleWidth(text) <= width) return text;
  const chars = [...text];
  let kept = '';
  for (let index = chars.length - 1; index >= 0; index--) {
    if (visibleWidth(`…${chars[index]}${kept}`) > width) break;
    kept = chars[index] + kept;
  }
  return `…${kept}`;
}

export const rule = (width: number, color: string) => paint('─'.repeat(Math.max(0, width)), { color });

/** Paints a background behind a whole line, re-opening it after nested color resets. */
export function withBackground(line: string, background: string, width?: number): string {
  const open = chalk.bgHex(background)('\0').split('\0')[0] ?? '';
  if (!open) return width === undefined ? line : fitLine(line, width, true);
  const body = width === undefined ? line : fitLine(line, width, true);
  return `${open}${body.replaceAll('\x1b[49m', `\x1b[49m${open}`).replaceAll('\x1b[0m', `\x1b[0m${open}`)}\x1b[49m`;
}

/** Exactly `height` lines, cutting extra ones and filling with blanks. */
export function block(lines: string[], height: number): string[] {
  const out = lines.slice(0, Math.max(0, height));
  while (out.length < height) out.push('');
  return out;
}

/** Lays columns side by side; each is padded to its width. */
export function columns(parts: { lines: string[]; width: number }[], height: number): string[] {
  const out: string[] = [];
  for (let row = 0; row < height; row++)
    out.push(parts.map(part => fitLine(part.lines[row] ?? '', part.width, true)).join(''));
  return out;
}

/** Indents every line by `count` spaces. */
export const indent = (lines: string[], count: number) => lines.map(line => ' '.repeat(count) + line);
