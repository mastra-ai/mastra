import type { HTMLAttributes, ReactNode } from 'react';
import { iconSizeClasses } from './icon-size-classes';
import type { IconSize } from './icon-size-classes';
import { iconTones } from './icon-tones';
import type { IconTone } from './icon-tones';
import { cn } from '@/lib/utils';

export type { IconSize } from './icon-size-classes';

export interface IconProps extends HTMLAttributes<HTMLSpanElement> {
  children: ReactNode;
  className?: string;
  /** A rung of the icon scale, or `fill`: the glyph fills the box its caller sizes (in pixels), centered. */
  size?: IconSize | 'fill';
  /** Ink of the icon. Omitted, it takes the color of the text around it. */
  tone?: IconTone;
}

// A block glyph centers with its wrapper; an inline one (Spinner is `inline-block`) sits low on the text baseline.
export const Icon = ({ children, className, size = 'md', tone, ...props }: IconProps) => {
  return (
    <span
      data-slot="icon"
      // A control (Button, menu row) inks the icons inside it; a toned icon keeps its own ink (`controlIconState`).
      data-tone={tone}
      className={cn(
        size === 'fill'
          ? 'flex items-center justify-center [&>svg]:size-full'
          : cn('block [&>svg]:block', iconSizeClasses[size]),
        tone && iconTones[tone],
        className,
      )}
      {...props}
    >
      {children}
    </span>
  );
};
