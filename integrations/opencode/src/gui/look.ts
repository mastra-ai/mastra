import { plainMarkdown } from '../ui/format.js';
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

interface TextStyle {
  readonly size: number;
  readonly lineHeight: number;
  readonly wrap: true;
  readonly color: Color;
}

/**
 * Text to select and copy. `ui.text` cuts a word longer than its line, of about `longest`
 * characters; `ui.markdown` wraps inside it, and copies as drawn. It links a web address whatever
 * the escaping.
 */
export function copyable(text: string, longest: number, style: TextStyle, layout: UiLayoutProps = {}): UiNode {
  if (!new RegExp(`[^\\s-]{${longest + 1}}`, 'u').test(text)) {
    return ui.text(text, { ...style, ...layout, selectable: true });
  }
  const { size, lineHeight, color } = style;
  // The app reads `color` (ui/nodes/markdown.rs), but its types leave it out.
  const props: UiMarkdownProps & { color: Color } = { ...layout, source: plainMarkdown(text), size, lineHeight, color };
  return ui.markdown(props);
}
