import { Fragment } from 'react';
import { SidebarCustomizeDropLine } from './sidebar-customize-drop-line';
import { SidebarCustomizeRow } from './sidebar-customize-row';
import type { SidebarCustomizeRowMoves } from './sidebar-customize-row';
import type { SidebarLayoutGroup } from './sidebar-layout';
import type { SidebarLinkPlacement } from './sidebar-visibility';
import type { CustomizeLinkGripProps } from './use-customize-link-move';
import { Button } from '@/ds/components/Button';
import { Input } from '@/ds/components/Input';
import { Txt } from '@/ds/components/Txt';
import { IconChevronDownMedium } from '@/ds/icons/central/IconChevronDownMedium';
import { IconChevronTopMedium } from '@/ds/icons/central/IconChevronTopMedium';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { SettingsContainer } from '@/ds/new/settings';

/** A group in Customize sidebar: its name and order controls, and its links in an inset card. */
export function SidebarCustomizeGroup({
  group,
  label,
  isFirst,
  isLast,
  focusName,
  movingId,
  dropIndex,
  focusGripId,
  onGripFocused,
  gripProps,
  movesFor,
  onPlacementChange,
  onRename,
  onMove,
  onRemove,
}: {
  group: SidebarLayoutGroup;
  /** The group's name as the sidebar shows it, or a stand-in for an untitled group. */
  label: string;
  isFirst: boolean;
  isLast: boolean;
  /** Just added, so its name is ready to type. */
  focusName: boolean;
  /** The link being dragged, wherever it is. */
  movingId?: string;
  /** Where the dragged link would land in this group, if it's over it. */
  dropIndex?: number;
  focusGripId?: string;
  onGripFocused: () => void;
  /** Unset when the sidebar can't be rearranged: no grips and no group controls. */
  gripProps?: (id: string) => CustomizeLinkGripProps;
  movesFor: (index: number) => SidebarCustomizeRowMoves;
  onPlacementChange: (id: string, placement: SidebarLinkPlacement) => void;
  onRename: (title: string) => void;
  onMove: (offset: -1 | 1) => void;
  onRemove: () => void;
}) {
  return (
    <section
      aria-label={label}
      data-customize-group={group.key}
      data-link-count={group.links.length}
      className="space-y-1.5"
    >
      <div data-customize-group-heading className="flex min-h-8 items-center gap-2">
        {group.custom ? (
          <Input
            size="sm"
            aria-label="Group name"
            defaultValue={group.title}
            autoFocus={focusName}
            onFocus={event => {
              if (focusName) event.currentTarget.select();
            }}
            onChange={event => onRename(event.target.value)}
            className="max-w-60"
          />
        ) : (
          <Txt as="h3" variant="label" tone="muted" className="flex-1">
            {label}
          </Txt>
        )}
        {gripProps ? (
          <span className="ml-auto flex shrink-0 items-center gap-0.5">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Move ${label} up`}
              disabled={isFirst}
              onClick={() => onMove(-1)}
            >
              <IconChevronTopMedium />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Move ${label} down`}
              disabled={isLast}
              onClick={() => onMove(1)}
            >
              <IconChevronDownMedium />
            </Button>
            {group.custom ? (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Delete ${label}`}
                tooltip={group.links.length ? 'Delete group; its links go back to their groups' : 'Delete group'}
                onClick={onRemove}
              >
                <IconCrossMedium />
              </Button>
            ) : null}
          </span>
        ) : null}
      </div>
      <SettingsContainer className="*:py-1!">
        <div className="flex min-h-8 flex-col">
          {group.links.map((item, index) => (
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
                  onGripFocused={onGripFocused}
                  onPlacementChange={placement => onPlacementChange(item.id, placement)}
                />
              </div>
            </Fragment>
          ))}
          {group.links.length === 0 ? (
            <Txt as="p" variant="body-sm" tone="muted" className="flex min-h-8 items-center">
              Drag links here.
            </Txt>
          ) : null}
          {/* After the last row, or under an empty group's hint: the same line either way. */}
          {dropIndex !== undefined && dropIndex >= group.links.length ? <SidebarCustomizeDropLine /> : null}
        </div>
      </SettingsContainer>
    </section>
  );
}
