import type { ComponentProps, ReactNode } from 'react';
import { statValueClassName } from './stat-value-style';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/lib/utils';

export type StatProps = ComponentProps<'div'>;

/** A label, a figure and an optional line of context, stacked. Put it in a `CardInset` to give it a tile. */
export function StatRoot({ className, ...props }: StatProps) {
  return <div data-slot="stat" className={cn('flex min-w-0 flex-col gap-1', className)} {...props} />;
}

type StatPartProps = { children: ReactNode; className?: string };

export function StatLabel({ children, className }: StatPartProps) {
  return (
    <Txt as="span" variant="caption" tone="muted" className={className}>
      {children}
    </Txt>
  );
}

export function StatValue({ children, className }: StatPartProps) {
  return <strong className={cn(statValueClassName, className)}>{children}</strong>;
}

export function StatCaption({ children, className }: StatPartProps) {
  return (
    <Txt as="span" variant="caption" tone="muted" className={className}>
      {children}
    </Txt>
  );
}
