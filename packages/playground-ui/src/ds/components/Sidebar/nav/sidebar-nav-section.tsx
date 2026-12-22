import type { ComponentPropsWithoutRef } from 'react';
import { cn } from '@/lib/utils';

export type SidebarNavSectionProps = ComponentPropsWithoutRef<'section'>;

export function SidebarNavSection({ className, children, ...props }: SidebarNavSectionProps) {
  return (
    <section
      className={cn(
        'relative grid grid-cols-[minmax(0,1fr)] content-center items-start',
        // The section owns the spacing around its title: groups sit 16px apart, titled or not, and a title is only as
        // tall as its text with 4px around it. Below the title, its parts (rows, folds, Show more) keep the rows' 1px
        // gap.
        'not-first:mt-4 *:has-[>header]:my-1 *:has-[>header]:min-h-0 *:has-[>header]:first:mt-0',
        '[&>:has(>header)~*+*]:mt-px',
        className,
      )}
      {...props}
    >
      {children}
    </section>
  );
}
