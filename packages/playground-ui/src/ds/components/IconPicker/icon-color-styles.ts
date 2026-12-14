import type { IconColor } from './lib/icon-appearance';

export interface IconColorStyle {
  label: string;
  glyph: string;
  tile: string;
  swatch: string;
}

// Classes are written out in full so Tailwind can find them. Tokens switch
// with the theme, which is why stored data names a hue and never a class.
export const ICON_COLOR_STYLES = {
  neutral: { label: 'Neutral', glyph: 'text-muted-foreground', tile: 'bg-fill-subtle', swatch: 'bg-muted-foreground' },
  red: {
    label: 'Red',
    glyph: 'text-badge-red-indicator',
    tile: 'bg-badge-red-subtle',
    swatch: 'bg-badge-red-indicator',
  },
  orange: {
    label: 'Orange',
    glyph: 'text-badge-orange-indicator',
    tile: 'bg-badge-orange-subtle',
    swatch: 'bg-badge-orange-indicator',
  },
  amber: {
    label: 'Amber',
    glyph: 'text-badge-amber-indicator',
    tile: 'bg-badge-amber-subtle',
    swatch: 'bg-badge-amber-indicator',
  },
  green: {
    label: 'Green',
    glyph: 'text-badge-green-indicator',
    tile: 'bg-badge-green-subtle',
    swatch: 'bg-badge-green-indicator',
  },
  cyan: {
    label: 'Cyan',
    glyph: 'text-badge-cyan-indicator',
    tile: 'bg-badge-cyan-subtle',
    swatch: 'bg-badge-cyan-indicator',
  },
  blue: {
    label: 'Blue',
    glyph: 'text-badge-blue-indicator',
    tile: 'bg-badge-blue-subtle',
    swatch: 'bg-badge-blue-indicator',
  },
  purple: {
    label: 'Purple',
    glyph: 'text-badge-purple-indicator',
    tile: 'bg-badge-purple-subtle',
    swatch: 'bg-badge-purple-indicator',
  },
  pink: {
    label: 'Pink',
    glyph: 'text-badge-pink-indicator',
    tile: 'bg-badge-pink-subtle',
    swatch: 'bg-badge-pink-indicator',
  },
} satisfies Record<IconColor, IconColorStyle>;
