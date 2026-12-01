import type { HTMLAttributes, ReactNode } from 'react';
import { iconSizeClasses } from './icon-size-classes';
import type { IconSize } from './icon-size-classes';
import { cn } from '@/lib/utils';

export type { IconSize } from './icon-size-classes';

export interface IconProps extends HTMLAttributes<HTMLSpanElement> {
  children: ReactNode;
  className?: string;
  size?: IconSize;
}

// The glyph is a block, so it fills the wrapper and centers with it. An inline one (Spinner is `inline-block`) would
// sit on the text baseline, making the wrapper taller and the glyph sit low in it.
export const Icon = ({ children, className, size = 'md', ...props }: IconProps) => {
  return (
    <span
      data-slot="icon"
      data-size={size}
      className={cn('block [&>svg]:block', iconSizeClasses[size], className)}
      {...props}
    >
      {children}
    </span>
  );
};
