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

/**
 * Lets words longer than `longest` characters wrap, with zero-width spaces: no text prop breaks
 * inside a word. Copied text keeps them, so `longest` is about what the narrowest line fits.
 */
export function breakable(text: string, longest: number): string {
  return text.replace(new RegExp(`[^\\s-]{${longest + 1},}`, 'gu'), word => word.replace(/.{8}(?=.)/gu, '$&\u200b'));
}
