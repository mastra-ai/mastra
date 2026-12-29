import { ui } from './host.js';

export const MEMORY_ICON = 'outline-brain';

// Text levels, brightest first. `text-base` is a grey in the app's theme, dimmer than `text-muted`
// in dark, so body text takes `text-chrome` as the app's own menus do.
const LINE = { size: 13, lineHeight: 20, wrap: true } as const;
export const TITLE = { size: 13, lineHeight: 16, weight: 'medium', color: 'text-chrome' } as const;
export const BODY = { ...LINE, color: 'text-chrome' } as const;
export const MUTED = { ...LINE, color: 'text-muted' } as const;
export const ERROR = { ...LINE, color: 'status-danger' } as const;

/** Of a memo that draws ages. */
export const minute = () => Math.floor(Date.now() / 60_000);

const longWords = (longest: number) => new RegExp(`[^\\s-]{${longest + 1},}`, 'gu');

/** Whether a word is longer than a line of `longest` characters; `ui.text` would cut it. */
export const overflows = (text: string, longest: number) => longWords(longest).test(text);

/** Lets long words wrap, with zero-width spaces. Not for selectable text: a copy keeps them. */
export function breakable(text: string, longest: number): string {
  return text.replace(longWords(longest), word => word.replace(/.{8}(?=.)/gu, '$&\u200b'));
}

/** Selectable text. `ui.code` wraps inside a long word, but has a font and a frame of its own. */
export function copyable(text: string, longest: number, style: UiTextProps, layout: UiLayoutProps = {}): UiNode {
  return overflows(text, longest)
    ? ui.code({ ...layout, content: text, wrap: true })
    : ui.text(text, { ...style, ...layout, selectable: true });
}
