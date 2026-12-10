import { controlStateColorTransition } from '@/ds/primitives/transitions';
import { quietTextHover, quietTextHoverInGroup } from '@/ds/primitives/typography';
import type { TextRole } from '@/ds/tokens';
import { cn } from '@/lib/utils';

const roles: Record<TextRole, string> = {
  hero: 'text-hero font-display',
  lead: 'text-lead',
  'display-lg': 'text-display-lg',
  display: 'text-display',
  title: 'text-title',
  heading: 'text-heading',
  subheading: 'text-subheading',
  body: 'text-body',
  label: 'text-label',
  'card-title': 'text-card-title',
  'card-title-tight': 'text-card-title-tight',
  'card-title-strong': 'text-card-title-strong',
  'body-sm': 'text-body-sm',
  menu: 'text-menu',
  column: 'text-column',
  caption: 'text-caption',
  eyebrow: 'text-eyebrow uppercase',
  meta: 'text-meta',
};

export const textTones = {
  ink: 'text-foreground',
  muted: 'text-muted-foreground',
  faint: 'text-subtle-foreground',
  // Status ink for text on a plain surface: an error, a warning, a success, a note. On a tinted surface the
  // surface's own component (Notice, Badge) sets the ink.
  destructive: 'text-destructive-foreground',
  warning: 'text-warning-foreground',
  success: 'text-success-indicator',
  info: 'text-info-indicator',
};

const fonts = {
  body: 'font-body',
  display: 'font-display',
  mono: 'font-mono',
};

const aligns = {
  start: 'text-start',
  center: 'text-center',
  end: 'text-end',
};

const wraps = {
  pretty: 'text-pretty',
  balance: 'text-balance',
  pre: 'whitespace-pre-wrap wrap-anywhere',
  anywhere: 'wrap-anywhere',
  nowrap: 'whitespace-nowrap',
};

const quiets = {
  self: cn(quietTextHover, controlStateColorTransition),
  group: cn(quietTextHoverInGroup, controlStateColorTransition),
};

const clamps = {
  1: 'line-clamp-1',
  2: 'line-clamp-2',
  3: 'line-clamp-3',
  4: 'line-clamp-4',
  5: 'line-clamp-5',
  6: 'line-clamp-6',
};

export interface TextStyleProps {
  variant?: TextRole;
  tone?: keyof typeof textTones;
  font?: keyof typeof fonts;
  /** Keeps the text on one line and cuts it with an ellipsis. */
  truncate?: boolean;
  /** Shows at most this many lines and cuts the last one with an ellipsis. */
  lines?: keyof typeof clamps;
  /** Gives every digit the same width, so figures line up in a column and hold still as they change. */
  numeric?: boolean;
  align?: keyof typeof aligns;
  /**
   * How lines break. `pretty` and `balance` even out the last lines of prose, `pre` keeps the text's own line
   * breaks (a log, a payload), `anywhere` lets a long id or URL break, `nowrap` keeps one line without cutting it.
   */
  wrap?: keyof typeof wraps;
  /**
   * Muted at rest, full ink on hover: `self` when the text is what's pointed at, `group` when its enclosing `group`
   * is (a card or a row the text describes). Takes the place of `tone`.
   */
  quiet?: keyof typeof quiets;
}

/** Shared by Txt and controls that must keep their native semantics and behavior. */
export function textStyle({ variant, tone, font, truncate, lines, numeric, align, wrap, quiet }: TextStyleProps) {
  return cn(
    variant && roles[variant],
    quiet ? quiets[quiet] : tone && textTones[tone],
    font && fonts[font],
    truncate && 'truncate',
    lines && clamps[lines],
    numeric && 'tabular-nums',
    align && aligns[align],
    wrap && wraps[wrap],
  );
}
