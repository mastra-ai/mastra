import { SidebarNavHeader } from '../nav/sidebar-nav-header';
import type { SidebarLink } from '../nav/sidebar-nav-link';
import { SidebarNavList } from '../nav/sidebar-nav-list';
import { SidebarNavSection } from '../nav/sidebar-nav-section';
import { SidebarNavSeparator } from '../nav/sidebar-nav-separator';
import { sidebarGroupLinks } from './sidebar-layout';
import type { SidebarLayoutGroup } from './sidebar-layout';
import { SidebarMoreLinks } from './sidebar-more-links';
import { SidebarSectionLink } from './sidebar-section-link';
import { getSidebarLinkKey } from './sidebar-visibility';

export function SidebarLayoutSection({
  group,
  isFirst,
  headerId,
  className,
  isActive,
  withMoreRow,
  onCustomize,
}: {
  group: SidebarLayoutGroup;
  isFirst: boolean;
  headerId?: string;
  className?: string;
  isActive?: (link: SidebarLink, activeCandidates: SidebarLink[]) => boolean;
  /** The sidebar's way into Customize sidebar, so one group always has More even with nothing folded. */
  withMoreRow: boolean;
  /** Opens Customize sidebar; unset when the sidebar isn't customizable. */
  onCustomize?: (returnFocusTo: HTMLElement | undefined) => void;
}) {
  const { activeCandidates, linkIsActive, inline, more, hasMoreRow } = sidebarGroupLinks({ group, isActive });
  const showSeparator = inline.length > 0 && group.separator;
  // Without Customize sidebar in it, a More with no folded links would open an empty menu.
  const showMore = onCustomize ? hasMoreRow || withMoreRow : more.length > 0;

  return (
    <SidebarNavSection className={className} aria-labelledby={headerId} aria-label={!headerId ? group.key : undefined}>
      {showSeparator ? <SidebarNavSeparator className="[&:after]:border-border" /> : null}
      {/* The list opens with rows, never a title: the first group's title is for screen readers only. */}
      {group.title && isFirst ? (
        <header id={headerId} className="sr-only">
          {group.title}
        </header>
      ) : null}
      {group.title && !isFirst ? (
        <SidebarNavHeader id={headerId} href={group.href} isActive={group.isHeaderActive}>
          {group.title}
        </SidebarNavHeader>
      ) : null}
      <SidebarNavList>
        {inline.map(({ link }) => (
          <SidebarSectionLink
            key={getSidebarLinkKey(link)}
            link={link}
            activeCandidates={activeCandidates}
            isActive={isActive}
          />
        ))}
        {showMore ? (
          <SidebarMoreLinks links={more.map(({ link }) => link)} isActive={linkIsActive} onCustomize={onCustomize} />
        ) : null}
      </SidebarNavList>
    </SidebarNavSection>
  );
}
