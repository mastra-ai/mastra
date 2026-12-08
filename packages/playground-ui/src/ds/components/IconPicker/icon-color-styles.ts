import type { IconColor } from '@internal/icons';
import type { IconTone } from '@/ds/icons/icon-tones';

export interface IconColorStyle {
  label: string;
  /** The glyph's ink. A toned glyph keeps it inside a control, which inks every other glyph. */
  tone: IconTone;
  tile: string;
  swatch: string;
}

// Classes are written out in full so Tailwind can find them. Tokens switch
// with the theme, which is why stored data names a hue and never a class.
export const ICON_COLOR_STYLES = {
  neutral: { label: 'Neutral', tone: 'muted', tile: 'bg-fill-subtle', swatch: 'bg-muted-foreground' },
  red: {
    label: 'Red',
    tone: 'red',
    tile: 'bg-badge-red-subtle',
    swatch: 'bg-badge-red-indicator',
  },
  orange: {
    label: 'Orange',
    tone: 'orange',
    tile: 'bg-badge-orange-subtle',
    swatch: 'bg-badge-orange-indicator',
  },
  amber: {
    label: 'Amber',
    tone: 'amber',
    tile: 'bg-badge-amber-subtle',
    swatch: 'bg-badge-amber-indicator',
  },
  green: {
    label: 'Green',
    tone: 'green',
    tile: 'bg-badge-green-subtle',
    swatch: 'bg-badge-green-indicator',
  },
  cyan: {
    label: 'Cyan',
    tone: 'cyan',
    tile: 'bg-badge-cyan-subtle',
    swatch: 'bg-badge-cyan-indicator',
  },
  blue: {
    label: 'Blue',
    tone: 'blue',
    tile: 'bg-badge-blue-subtle',
    swatch: 'bg-badge-blue-indicator',
  },
  purple: {
    label: 'Purple',
    tone: 'purple',
    tile: 'bg-badge-purple-subtle',
    swatch: 'bg-badge-purple-indicator',
  },
  pink: {
    label: 'Pink',
    tone: 'pink',
    tile: 'bg-badge-pink-subtle',
    swatch: 'bg-badge-pink-indicator',
  },
} satisfies Record<IconColor, IconColorStyle>;
