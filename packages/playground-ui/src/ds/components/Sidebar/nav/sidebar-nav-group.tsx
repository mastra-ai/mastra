import { useId } from 'react';
import type { ReactNode } from 'react';
import type { SidebarState } from '../root/sidebar-context';
import { useMaybeSidebarState } from '../root/sidebar-context';
import { SidebarNavFold } from './sidebar-nav-fold';
import { SidebarNavLabel } from './sidebar-nav-label';
import { SidebarNavLink } from './sidebar-nav-link';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';

export type SidebarNavGroupProps = {
  title: string;
  icon?: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** One of its pages is the current one. Closed, or on the collapsed rail, the row lights up in its place. */
  isActive?: boolean;
  state?: SidebarState;
  /** Its pages, as `Sidebar.NavLink`s. */
  children: ReactNode;
};

// A thin line under the row's icon runs down the open pages, which start past it. The 1px above them is the first
// page's margin, not the list's padding, so a closed group adds no height.
const pagesClassName = [
  'relative [&>li:first-child]:mt-px',
  'before:pointer-events-none before:absolute before:inset-y-0 before:z-10 before:w-px before:bg-border-strong',
  'before:left-[calc(var(--sidebar-inside)+8px)]',
  '[&>li>a]:pl-[calc(var(--sidebar-inside)+var(--spacing-icon-md))]',
].join(' ');

/**
 * A row that unfolds its group's pages in place under it, each indented along a thin line under the row's icon.
 * Put it in a `Sidebar.NavList`; it is one of its rows.
 */
export function SidebarNavGroup({
  title,
  icon,
  open,
  onOpenChange,
  isActive,
  state: stateProp,
  children,
}: SidebarNavGroupProps) {
  const context = useMaybeSidebarState();
  const state = stateProp ?? context?.state ?? 'default';
  const isCollapsed = state === 'collapsed';
  const id = useId();
  // On the collapsed rail the pages have no room, so the row opens the sidebar with its group unfolded.
  const toggle = () => {
    if (isCollapsed && context) {
      context.expand();
      onOpenChange(true);
      return;
    }
    onOpenChange(!open);
  };

  return (
    <SidebarNavLink
      link={{ name: title, url: '', opensView: false }}
      isActive={isActive && (!open || isCollapsed)}
      state={state}
      render={
        <button
          type="button"
          // The rail renders no pages, so there it reports none.
          aria-expanded={!isCollapsed && open}
          aria-controls={isCollapsed ? undefined : id}
          onClick={toggle}
        >
          {icon}
          <SidebarNavLabel state={state}>{title}</SidebarNavLabel>
          {isCollapsed ? null : (
            // Turns with the same timing as the pages folding under it.
            <DisclosureChevron
              direction="right"
              className="!size-icon-sm !text-hint-icon duration-200 ease-[cubic-bezier(0.23,1,0.32,1)]"
            />
          )}
        </button>
      }
      subItems={
        <SidebarNavFold id={id} open={open} className={pagesClassName}>
          {children}
        </SidebarNavFold>
      }
    />
  );
}
