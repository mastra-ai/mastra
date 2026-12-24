import { Collapsible } from '@base-ui/react/collapsible';
import type { ComponentProps } from 'react';

import { cn } from '@/lib/utils';

import './composer-header.css';

export interface ComposerHeaderProps extends ComponentProps<'div'> {
  /** Animate visibility while retaining content through the closing transition. */
  open?: boolean;
}

/**
 * Optional context above ComposerRing or ComposerBox. It floats over the content above the composer, so opening it
 * never moves the transcript. Empty rendered content occupies no space.
 */
export function ComposerHeader({ className, children, open = true, ...props }: ComposerHeaderProps) {
  return (
    <Collapsible.Root
      open={open}
      data-slot="composer-header"
      className={cn('composer-header relative isolate mx-auto w-full max-w-3xl', className)}
      {...props}
    >
      {/* One px wider each side, so its inset rim lines up with the composer's outset one. */}
      <Collapsible.Panel className="composer-header-panel -mx-px">
        <div
          data-slot="composer-header-surface"
          className="flex flex-col gap-3 overflow-hidden rounded-t-(--composer-radius) bg-card px-3 pt-3 pb-8 text-body-sm text-muted-foreground shadow-[inset_0_0_0_1px_var(--surface-rim)] empty:hidden"
        >
          {children}
        </div>
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

export interface ComposerHeaderRowProps extends ComponentProps<'div'> {
  tone?: 'default' | 'destructive';
}

export function ComposerHeaderRow({ className, tone = 'default', ...props }: ComposerHeaderRowProps) {
  return (
    <div
      data-slot="composer-header-row"
      className={cn(
        'flex min-w-0 flex-wrap items-center gap-2 [&>svg]:size-icon-sm [&>svg]:shrink-0',
        tone === 'destructive' && 'text-destructive-foreground',
        className,
      )}
      {...props}
    />
  );
}

export type ComposerHeaderContentProps = ComponentProps<'div'>;

export function ComposerHeaderContent({ className, ...props }: ComposerHeaderContentProps) {
  return (
    <div data-slot="composer-header-content" className={cn('min-w-0 flex-1 wrap-anywhere', className)} {...props} />
  );
}
