import type { SidebarLink } from '../nav/sidebar-nav-link';
import { SidebarSectionsContent } from './sidebar-sections-content';
import { defaultVisibilityStorageKey } from './sidebar-visibility';
import type { OptionalSidebarLink } from './sidebar-visibility';

export type SidebarSection = {
  key: string;
  title?: string;
  href?: string;
  links: SidebarLink[];
  moreLinks?: OptionalSidebarLink[];
  separator?: boolean;
  isHeaderActive?: boolean;
};

export type SidebarSectionsProps = {
  sections: SidebarSection[];
  isActive?: (link: SidebarLink, activeCandidates: SidebarLink[]) => boolean;
  className?: string;
  visibilityStorageKey?: string;
  /**
   * Offers Customize sidebar from a More row that always ends the sidebar, and applies the layout people save there.
   * Unset, it's on when any section has `moreLinks` and off otherwise. Off, the sidebar keeps its default layout and
   * shows More only when it holds folded `moreLinks`.
   */
  customizable?: boolean;
  /**
   * Lets people rearrange the whole sidebar in Customize sidebar: drag any link within or between groups, hide any
   * link, and add their own groups. Implies `customizable`; without it, Customize sidebar only shows or hides the
   * `moreLinks`.
   */
  reorderable?: boolean;
};

export function SidebarSections({
  visibilityStorageKey = defaultVisibilityStorageKey,
  ...props
}: SidebarSectionsProps) {
  return <SidebarSectionsContent key={visibilityStorageKey} {...props} visibilityStorageKey={visibilityStorageKey} />;
}
