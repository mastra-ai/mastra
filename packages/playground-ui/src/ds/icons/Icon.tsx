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

// A block glyph centers with its wrapper; an inline one (Spinner is `inline-block`) sits low on the text baseline.
export const Icon = ({ children, className, size = 'md', ...props }: IconProps) => {
  return (
    <span data-slot="icon" className={cn('block [&>svg]:block', iconSizeClasses[size], className)} {...props}>
      {children}
    </span>
  );
};
