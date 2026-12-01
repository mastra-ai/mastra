import { SidebarNavHeader } from '../nav/sidebar-nav-header';
import type { SidebarLink } from '../nav/sidebar-nav-link';
import { SidebarNavList } from '../nav/sidebar-nav-list';
import { SidebarNavSection } from '../nav/sidebar-nav-section';
import { SidebarNavSeparator } from '../nav/sidebar-nav-separator';
import { SidebarCustomizableLink } from './sidebar-customizable-link';
import { sidebarGroupLinks } from './sidebar-layout';
import type { SidebarLayoutGroup } from './sidebar-layout';
import { SidebarMoreLinks } from './sidebar-more-links';
import type { SidebarLinkPlacement } from './sidebar-visibility';
import { getSidebarLinkKey } from './sidebar-visibility';

export function SidebarLayoutSection({
  group,
  isFirst,
  headerId,
  className,
  isActive,
  onPlacementChange,
  onCustomize,
}: {
  group: SidebarLayoutGroup;
  isFirst: boolean;
  headerId?: string;
  className?: string;
  isActive?: (link: SidebarLink, activeCandidates: SidebarLink[]) => boolean;
  onPlacementChange: (id: string, placement: SidebarLinkPlacement) => void;
  onCustomize: (returnFocusTo: HTMLElement | null) => void;
}) {
  const { activeCandidates, linkIsActive, inline, more, hasMoreRow } = sidebarGroupLinks({ group, isActive });
  const showSeparator = inline.length > 0 && group.separator;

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
        {inline.map(({ id, link, placement }) => (
          <SidebarCustomizableLink
            key={getSidebarLinkKey(link)}
            link={link}
            activeCandidates={activeCandidates}
            isActive={isActive}
            placement={placement}
            onPlacementChange={next => onPlacementChange(id, next)}
            onCustomize={onCustomize}
          />
        ))}
        {hasMoreRow ? (
          <SidebarMoreLinks links={more.map(({ link }) => link)} isActive={linkIsActive} onCustomize={onCustomize} />
        ) : null}
      </SidebarNavList>
    </SidebarNavSection>
  );
}
