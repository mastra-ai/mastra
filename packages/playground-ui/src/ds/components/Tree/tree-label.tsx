import * as React from 'react';
import { cn } from '@/lib/utils';

export interface TreeLabelProps extends React.HTMLAttributes<HTMLSpanElement> {
  className?: string;
  /** Typeface of the label. `mono` for a machine name: a path, a key, an identifier. */
  font?: 'body' | 'mono';
  children: React.ReactNode;
}

export const TreeLabel = React.forwardRef<HTMLSpanElement, TreeLabelProps>(
  ({ className, font = 'body', children, ...props }, ref) => (
    <span ref={ref} className={cn('truncate text-foreground', font === 'mono' && 'font-mono', className)} {...props}>
      {children}
    </span>
  ),
);
TreeLabel.displayName = 'Tree.Label';
