import type { IconAppearance } from '@internal/icons';
import type { HTMLAttributes, ReactNode } from 'react';
import { ICON_CATALOG } from './icon-catalog';
import { iconPaint } from './icon-paint';
import { iconSizeClasses } from '@/ds/icons/icon-size-classes';
import type { IconSize } from '@/ds/icons/icon-size-classes';
import { iconTones } from '@/ds/icons/icon-tones';
import { cn } from '@/lib/utils';

export type IconTileProps = Omit<HTMLAttributes<HTMLSpanElement>, 'children'> & {
  /** A value from `parseIconAppearance`. `undefined` draws `fallback`. */
  appearance: IconAppearance | undefined;
  /** What the host draws when the entity has no icon, or one this build does not know. */
  fallback: ReactNode;
  size?: IconSize;
  /** Names the tile for screen readers. Without it the tile is decorative. */
  label?: string;
};

export function IconTile({ appearance, fallback, size = 'md', label, className, style, ...props }: IconTileProps) {
  const paint = iconPaint(appearance?.hue);
  const Glyph = appearance && ICON_CATALOG[appearance.name].Glyph;

  return (
    <span
      data-slot="icon-tile"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cn(
        // A tile set in a rounded container takes its radius from `--icon-tile-radius`, to stay concentric with it.
        'inline-flex shrink-0 items-center justify-center rounded-(--icon-tile-radius,var(--radius-md)) p-1',
        iconSizeClasses[size],
        paint.tile,
        iconTones[paint.tone],
        className,
      )}
      style={{ ...paint.style, ...style }}
      {...props}
    >
      {Glyph ? <Glyph tone={paint.tone} /> : fallback}
    </span>
  );
}
