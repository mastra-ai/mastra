import { ICON_HUES } from '@internal/icons';
import type { CSSProperties } from 'react';
import type { IconTone } from '@/ds/icons/icon-tones';

/** How an icon's color draws in each place it shows. */
export interface IconPaint {
  /**
   * Sets `--icon-hue`, which the hue classes read. It inherits, so the outermost element wearing one of
   * these classes carries it. Undefined for neutral, whose classes read no hue.
   */
  style: CSSProperties | undefined;
  /** The glyph's ink. A toned glyph keeps it inside a control, which inks every other glyph. */
  tone: IconTone;
  /** A quiet fill behind the glyph: a tile, a lane. */
  tile: string;
  /** A stronger fill, for the lane under the pointer. */
  strongTile: string;
  /** Where a gradient tint starts, for a lane header. */
  fadeFrom: string;
  /** A solid dot of the color, for a swatch. */
  swatch: string;
}

// Classes are written out in full so Tailwind can find them. The tokens hold one lightness and chroma per
// theme, which is why stored data names a hue and never a class or a CSS color.
const NEUTRAL_PAINT: IconPaint = {
  style: undefined,
  tone: 'muted',
  tile: 'bg-fill-subtle',
  strongTile: 'bg-fill-strong',
  fadeFrom: 'from-fill-subtle',
  swatch: 'bg-muted-foreground',
};

/** The paint for a hue in degrees, or neutral without one. */
export function iconPaint(hue: number | undefined): IconPaint {
  if (hue === undefined) return NEUTRAL_PAINT;
  const style: CSSProperties & Record<'--icon-hue', number> = { '--icon-hue': hue };
  return {
    style,
    tone: 'hue',
    tile: 'bg-icon-hue-subtle',
    strongTile: 'bg-icon-hue-strong',
    fadeFrom: 'from-icon-hue-subtle',
    swatch: 'bg-icon-hue',
  };
}

const PRESET_LABELS = new Map<number, string>(
  Object.entries(ICON_HUES).map(([name, hue]) => [hue, `${name[0]?.toUpperCase()}${name.slice(1)}`]),
);

/** What a screen reader hears for a hue: its preset's name, or its degrees when it has none. */
export function iconHueLabel(hue: number | undefined): string {
  if (hue === undefined) return 'Neutral';
  return PRESET_LABELS.get(hue) ?? `Hue ${hue}°`;
}
