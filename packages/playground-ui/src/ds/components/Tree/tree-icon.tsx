import * as React from 'react';
import { iconTones } from '@/ds/icons/icon-tones';
import type { IconTone } from '@/ds/icons/icon-tones';
import { cn } from '@/lib/utils';

export interface TreeIconProps {
  className?: string;
  /**
   * Ink of the icon. Left out, it takes the row's ink. `muted` for a container (a folder), `ink` for an item that
   * leads (a source file), or a hue that tells a kind apart.
   */
  tone?: IconTone;
  children: React.ReactNode;
}

export const TreeIcon = React.forwardRef<HTMLSpanElement, TreeIconProps>(({ className, tone, children }, ref) => (
  <span ref={ref} className={cn('flex shrink-0 items-center [&>svg]:size-icon-sm', tone && iconTones[tone], className)}>
    {children}
  </span>
));
TreeIcon.displayName = 'Tree.Icon';
