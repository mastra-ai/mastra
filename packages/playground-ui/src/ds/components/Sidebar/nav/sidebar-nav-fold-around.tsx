import { Fragment } from 'react';
import type { ReactNode } from 'react';
import { SidebarNavFold } from './sidebar-nav-fold';
import { SidebarNavList } from './sidebar-nav-list';
import { cn } from '@/lib/utils';

export type SidebarNavFoldRow = { key: string; isActive?: boolean; row: ReactNode };

export type SidebarNavFoldAroundProps = {
  open: boolean;
  rows: SidebarNavFoldRow[];
  /** The id a `Sidebar.NavHeader`'s `controls` names. */
  id?: string;
};

/**
 * A `Sidebar.NavFold` that keeps the row you're on in sight while the section is closed: the rows before and after it
 * fold, it stays.
 */
export function SidebarNavFoldAround({ open, rows, id }: SidebarNavFoldAroundProps) {
  const at = rows.findIndex(row => row.isActive);
  const current = rows[at];
  const fold = (some: SidebarNavFoldRow[]) =>
    some.length > 0 ? (
      <SidebarNavFold open={open}>
        {some.map(({ key, row }) => (
          <Fragment key={key}>{row}</Fragment>
        ))}
      </SidebarNavFold>
    ) : null;

  return (
    // The lists keep the rows' 1px gap between them while open; closed, the folds have no height and nothing to space.
    <div id={id} className={cn('flex flex-col', open && 'gap-px')}>
      {!current ? (
        fold(rows)
      ) : (
        <>
          {fold(rows.slice(0, at))}
          <SidebarNavList key={current.key}>{current.row}</SidebarNavList>
          {fold(rows.slice(at + 1))}
        </>
      )}
    </div>
  );
}
