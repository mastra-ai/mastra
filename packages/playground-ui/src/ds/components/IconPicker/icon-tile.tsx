import type { HTMLAttributes, ReactNode } from 'react';
import { ICON_CATALOG } from './icon-catalog';
import { ICON_COLOR_STYLES } from './icon-color-styles';
import type { IconAppearance } from './lib/icon-appearance';
import { iconSizeClasses } from '@/ds/icons/icon-size-classes';
import type { IconSize } from '@/ds/icons/icon-size-classes';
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

export function IconTile({ appearance, fallback, size = 'md', label, className, ...props }: IconTileProps) {
  const style = ICON_COLOR_STYLES[appearance?.color ?? 'neutral'];
  const Glyph = appearance && ICON_CATALOG[appearance.name].Glyph;

  return (
    <span
      data-slot="icon-tile"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-md p-1',
        iconSizeClasses[size],
        style.tile,
        style.glyph,
        className,
      )}
      {...props}
    >
      {Glyph ? <Glyph /> : fallback}
    </span>
  );
}
