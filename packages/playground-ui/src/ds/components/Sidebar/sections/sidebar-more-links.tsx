import { Fragment, useRef } from 'react';
import type { ReactNode } from 'react';
import { SidebarNavLabel } from '../nav/sidebar-nav-label';
import type { SidebarLink } from '../nav/sidebar-nav-link';
import { SidebarNavLink } from '../nav/sidebar-nav-link';
import { useMaybeSidebarState } from '../root/sidebar-context';
import { getSidebarLinkKey } from './sidebar-visibility';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { IconDotGrid1x3Horizontal } from '@/ds/icons/central/IconDotGrid1x3Horizontal';
import { IconSettingsSliderHor } from '@/ds/icons/central/IconSettingsSliderHor';

export type SidebarMoreLinksProps = {
  /** The group's links folded into More. */
  links: SidebarLink[];
  isActive: (link: SidebarLink) => boolean;
  /** Opens Customize sidebar, given the element to return focus to; unset when the sidebar isn't customizable. */
  onCustomize?: (returnFocusTo: HTMLElement | undefined) => void;
};

/** A group's More row: the links folded into it, and Customize sidebar when the sidebar is customizable. */
export function SidebarMoreLinks({ links, isActive, onCustomize }: SidebarMoreLinksProps) {
  const context = useMaybeSidebarState();
  const Link = context?.LinkComponent ?? 'a';
  const moreTriggerRef = useRef<HTMLButtonElement>(null);

  function renderMenuLink(link: SidebarLink, nested = false): ReactNode {
    return (
      <Fragment key={getSidebarLinkKey(link)}>
        <DropdownMenu.Item
          nativeButton={false}
          inset={nested}
          render={
            <Link
              href={link.url}
              {...(/^(https?:)?\/\//.test(link.url) ? { target: '_blank', rel: 'noreferrer' } : {})}
            />
          }
          aria-current={isActive(link) ? 'page' : undefined}
        >
          {link.icon}
          {link.name}
        </DropdownMenu.Item>
        {link.children?.map(child => renderMenuLink(child, true))}
      </Fragment>
    );
  }

  return (
    <DropdownMenu modal={false}>
      <SidebarNavLink
        link={{ name: 'More', url: '', icon: <IconDotGrid1x3Horizontal /> }}
        render={
          <DropdownMenu.Trigger ref={moreTriggerRef} render={<button type="button" />} aria-label="More">
            <IconDotGrid1x3Horizontal aria-hidden="true" />
            <SidebarNavLabel>More</SidebarNavLabel>
          </DropdownMenu.Trigger>
        }
      />
      <DropdownMenu.Content align="start" aria-label="More navigation" className="min-w-44">
        {links.map(link => renderMenuLink(link))}
        {onCustomize ? (
          <>
            {links.length > 0 && <DropdownMenu.Separator />}
            <DropdownMenu.Item onClick={() => onCustomize(moreTriggerRef.current ?? undefined)}>
              <IconSettingsSliderHor />
              Customize sidebar
            </DropdownMenu.Item>
          </>
        ) : null}
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
