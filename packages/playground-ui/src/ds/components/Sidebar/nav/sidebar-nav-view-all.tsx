import type { ComponentProps, ReactNode } from 'react';
import type { SidebarState } from '../root/sidebar-context';
import { useMaybeSidebarState } from '../root/sidebar-context';
import { quietRowClasses } from './sidebar-nav-item-classes';
import { QuietRowGlyph } from './sidebar-nav-quiet-row-glyph';
import type { LinkComponent } from '@/ds/types/link-component';
import { cn } from '@/lib/utils';

export type SidebarNavViewAllProps = Omit<ComponentProps<'a'>, 'href' | 'children'> & {
  /** The page with the whole list. */
  href: string;
  /** What it opens, e.g. `View all 40 agents`. */
  children: ReactNode;
  /** On the page it opens. */
  isActive?: boolean;
  state?: SidebarState;
  LinkComponent?: LinkComponent;
};

/**
 * Ends a list too long to unfold in the sidebar with a link to the page that has all of it. It looks like
 * `NavShowMore variant="row"`, the row it stands in for, and hides on the collapsed rail like it.
 */
export function SidebarNavViewAll({
  href,
  children,
  isActive = false,
  state: stateProp,
  LinkComponent: LinkProp,
  className,
  ...props
}: SidebarNavViewAllProps) {
  const context = useMaybeSidebarState();
  const state = stateProp ?? context?.state ?? 'default';
  const Link: LinkComponent = LinkProp ?? context?.LinkComponent ?? 'a';
  if (state === 'collapsed') return null;

  return (
    <Link
      href={href}
      aria-current={isActive ? 'page' : undefined}
      className={cn(quietRowClasses, isActive && 'bg-fill-subtle text-foreground', className)}
      {...props}
    >
      <QuietRowGlyph />
      <span className="truncate">{children}</span>
    </Link>
  );
}
