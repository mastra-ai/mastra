import { useState } from 'react';
import type { ComponentType, SVGProps } from 'react';

import { SearchInput } from '@/ds/components/SearchInput';
import { Sidebar, useSidebar } from '@/ds/components/Sidebar';
import { Txt } from '@/ds/components/Txt';
import { IconArrowLeft } from '@/ds/icons/central/IconArrowLeft';
import type { LinkComponent } from '@/ds/types/link-component';

export type SettingsNavIcon = ComponentType<SVGProps<SVGSVGElement>>;

/** A settings destination. Sections and link-outs (e.g. Connections → a host page) share this shape. */
export interface SettingsNavItem {
  id: string;
  label: string;
  icon: SettingsNavIcon;
  href: string;
  searchText: string;
}

export interface SettingsNavGroup {
  id: string;
  label: string;
  items: SettingsNavItem[];
}

export interface SettingsNavigationProps {
  groups: SettingsNavGroup[];
  /** Id of the section on screen; link-outs never match. */
  activeId?: string;
  /** Omit when the host already draws its own back control, e.g. a nav stack header. */
  onBack?: () => void;
  backLabel?: string;
  LinkComponent?: LinkComponent;
}

function filterSettingsGroups(groups: SettingsNavGroup[], query: string): SettingsNavGroup[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return groups;
  return groups
    .map(group => ({ ...group, items: group.items.filter(({ searchText }) => searchText.includes(normalized)) }))
    .filter(group => group.items.length > 0);
}

export function SettingsNavigation({
  groups,
  activeId,
  onBack,
  backLabel = 'Back to app',
  LinkComponent,
}: SettingsNavigationProps) {
  const { state, LinkComponent: sidebarLink } = useSidebar();
  const Link = LinkComponent ?? sidebarLink ?? 'a';
  const [query, setQuery] = useState('');
  const filteredGroups = filterSettingsGroups(groups, query);

  return (
    <>
      {onBack && (
        <Sidebar.NavList>
          <Sidebar.NavLink asChild link={{ name: backLabel, url: '#', icon: <IconArrowLeft /> }}>
            <button type="button" aria-label={backLabel} onClick={onBack}>
              <IconArrowLeft aria-hidden="true" />
              <Sidebar.NavLabel>{backLabel}</Sidebar.NavLabel>
            </button>
          </Sidebar.NavLink>
        </Sidebar.NavList>
      )}
      {state === 'default' && (
        <div className="py-2">
          <SearchInput label="Search settings" placeholder="Search settings" value={query} onValueChange={setQuery} />
        </div>
      )}
      {filteredGroups.length > 0 ? (
        filteredGroups.map(group => {
          const headerId = `settings-${group.id}`;
          return (
            <Sidebar.NavSection key={group.id} aria-labelledby={headerId}>
              <Sidebar.NavHeader id={headerId}>{group.label}</Sidebar.NavHeader>
              <Sidebar.NavList>
                {group.items.map(({ id, label, icon: Icon, href }) => {
                  const isActive = activeId === id;
                  return (
                    <Sidebar.NavLink
                      key={id}
                      asChild
                      isActive={isActive}
                      link={{ name: label, url: '#', icon: <Icon /> }}
                    >
                      <Link href={href} aria-label={label} aria-current={isActive ? 'page' : undefined}>
                        <Icon aria-hidden="true" />
                        <Sidebar.NavLabel>{label}</Sidebar.NavLabel>
                      </Link>
                    </Sidebar.NavLink>
                  );
                })}
              </Sidebar.NavList>
            </Sidebar.NavSection>
          );
        })
      ) : (
        <Txt as="p" variant="caption" role="status" className="px-3 py-2">
          No settings found.
        </Txt>
      )}
    </>
  );
}
