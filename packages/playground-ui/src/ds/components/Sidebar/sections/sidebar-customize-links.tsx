import { Fragment } from 'react';
import { SidebarCustomizeDropLine } from './sidebar-customize-drop-line';
import { SidebarCustomizeRow } from './sidebar-customize-row';
import type { SidebarCustomizeRowMoves } from './sidebar-customize-row';
import type { SidebarLayoutLink } from './sidebar-layout';
import type { SidebarLinkPlacement } from './sidebar-visibility';
import type { CustomizeLinkGripProps } from './use-customize-link-move';
import { Txt } from '@/ds/components/Txt';
import { SettingsContainer } from '@/ds/new/settings';

/** A group's links in an inset card, with the line a dragged link would land on. */
export function SidebarCustomizeLinks({
  links,
  dropIndex,
  movingId,
  focusGripId,
  gripProps,
  movesFor,
  onPlacementChange,
}: {
  links: SidebarLayoutLink[];
  /** Where the dragged link would land in this group, if it's over it. */
  dropIndex?: number;
  /** The link being dragged, wherever it is. */
  movingId?: string;
  focusGripId?: string;
  /** Unset when the sidebar can't be rearranged: rows have no grip. */
  gripProps?: (id: string) => CustomizeLinkGripProps;
  movesFor: (index: number) => SidebarCustomizeRowMoves;
  onPlacementChange: (id: string, placement: SidebarLinkPlacement) => void;
}) {
  return (
    <SettingsContainer className="*:py-1!">
      <div className="flex min-h-8 flex-col">
        {links.map((item, index) => (
          <Fragment key={item.id}>
            {dropIndex === index ? <SidebarCustomizeDropLine /> : null}
            <div className={index > 0 ? 'border-t border-separator' : undefined}>
              <SidebarCustomizeRow
                item={item}
                index={index}
                gripProps={gripProps?.(item.id)}
                moves={movesFor(index)}
                dimmed={item.id === movingId}
                focusGrip={item.id === focusGripId}
                onPlacementChange={placement => onPlacementChange(item.id, placement)}
              />
            </div>
          </Fragment>
        ))}
        {links.length === 0 ? (
          <Txt as="p" variant="body-sm" tone="muted" className="flex min-h-8 items-center">
            Drag links here.
          </Txt>
        ) : null}
        {/* After the last row, or under an empty group's hint: the same line either way. */}
        {dropIndex !== undefined && dropIndex >= links.length ? <SidebarCustomizeDropLine /> : null}
      </div>
    </SettingsContainer>
  );
}
