import type { ComponentPropsWithoutRef } from 'react';
import { SidebarNavList } from './sidebar-nav-list';
import { cn } from '@/lib/utils';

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
        'grid transition-[grid-template-rows,opacity] ease-out-custom motion-reduce:transition-none',
        open ? 'grid-rows-[1fr] duration-normal' : 'grid-rows-[0fr] opacity-0 duration-fast',
      )}
    >
      <SidebarNavList {...props} className={cn('min-h-0 overflow-hidden', className)}>
        {children}
      </SidebarNavList>
    </div>
  );
}
