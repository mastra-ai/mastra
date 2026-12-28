import type { ComponentPropsWithoutRef } from 'react';
import { SidebarNavList } from './sidebar-nav-list';
import { cn } from '@/lib/utils';

/** The motion of a chevron that opens a `Sidebar.NavFold`, so it turns on the fold's curve. */
export const foldChevronMotion = 'duration-200 ease-[cubic-bezier(0.23,1,0.32,1)]';

export type SidebarNavFoldProps = ComponentPropsWithoutRef<'ul'> & {
  open: boolean;
};

/**
 * Rows that open and close as one block, in place: the space and the rows' fade change together, and the rows keep
 * their size and gaps the whole way. Closed rows are inert, so focus never lands on what isn't shown. Give it the
 * `id` a `Sidebar.NavHeader`'s `controls` names.
 */
export function SidebarNavFold({ open, className, children, ...props }: SidebarNavFoldProps) {
  return (
    <div
      inert={!open}
      data-slot="sidebar-nav-fold"
      className={cn(
        // Space and rows change together, never one after the other; closing fades the rows faster than it closes.
        'grid [--fold-ease:cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none',
        open
          ? 'grid-rows-[1fr] [transition:grid-template-rows_180ms_var(--fold-ease),opacity_180ms_var(--fold-ease)]'
          : 'grid-rows-[0fr] opacity-0 [transition:grid-template-rows_180ms_var(--fold-ease),opacity_100ms_ease-out]',
      )}
    >
      {/* Rows start at the top, so they stay in place while the space under them opens and closes. */}
      <SidebarNavList {...props} className={cn('min-h-0 content-start overflow-hidden', className)}>
        {children}
      </SidebarNavList>
    </div>
  );
}
