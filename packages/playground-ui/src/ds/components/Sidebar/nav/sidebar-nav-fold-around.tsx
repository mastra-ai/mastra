import { Fragment } from 'react';
import type { ReactNode } from 'react';
import { SidebarNavFold } from './sidebar-nav-fold';
import { SidebarNavList } from './sidebar-nav-list';

export type SidebarNavFoldRow = { key: string; isActive?: boolean; row: ReactNode };

export type SidebarNavFoldAroundProps = {
  open: boolean;
  rows: SidebarNavFoldRow[];
  /** What goes under the rows while the section is open (a `Sidebar.NavShowMore`, a load-more): it folds with them. */
  footer?: ReactNode;
  /** The id a `Sidebar.NavHeader`'s `controls` names. */
  id?: string;
};

/**
 * A `Sidebar.NavFold` that keeps the row you're on in sight while the section is closed: the rows before and after it
 * fold, it stays.
 */
export function SidebarNavFoldAround({ open, rows, footer, id }: SidebarNavFoldAroundProps) {
  const at = rows.findIndex(row => row.isActive);
  const current = rows[at];
  const before = current ? rows.slice(0, at) : [];
  const after = current ? rows.slice(at + 1) : rows;
  const render = (some: SidebarNavFoldRow[]) => some.map(({ key, row }) => <Fragment key={key}>{row}</Fragment>);

  return (
    // The 1px between the current row and the folds is the folds' own rows' margin, so it opens and closes with them
    // instead of jumping, and a closed section has none.
    <div id={id} className="flex flex-col">
      {before.length > 0 ? (
        <SidebarNavFold open={open} className="[&>li:last-child]:mb-px">
          {render(before)}
        </SidebarNavFold>
      ) : null}
      {current ? <SidebarNavList key={current.key}>{current.row}</SidebarNavList> : null}
      {after.length > 0 || footer ? (
        <SidebarNavFold open={open} className={current ? '[&>li:first-child]:mt-px' : undefined}>
          {render(after)}
          {footer ? <li className="empty:hidden">{footer}</li> : null}
        </SidebarNavFold>
      ) : null}
    </div>
  );
}
