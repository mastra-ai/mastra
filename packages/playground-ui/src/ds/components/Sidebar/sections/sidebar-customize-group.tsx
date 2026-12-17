import type { ReactNode } from 'react';
import type { SidebarLayoutGroup } from './sidebar-layout';

/** A group in Customize sidebar: its heading over its links, marked so a dragged link can find where it lands. */
export function SidebarCustomizeGroup({
  group,
  label,
  children,
}: {
  group: SidebarLayoutGroup;
  /** The group's name as the sidebar shows it, or a stand-in for an untitled group. */
  label: string;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={label}
      data-customize-group={group.key}
      data-link-count={group.links.length}
      className="space-y-1.5"
    >
      {children}
    </section>
  );
}
