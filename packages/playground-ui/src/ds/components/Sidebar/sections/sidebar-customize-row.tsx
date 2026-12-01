import { useEffect, useRef } from 'react';
import type { SidebarLayoutLink } from './sidebar-layout';
import { isSidebarLinkPlacement, sidebarLinkPlacementLabels, sidebarLinkPlacements } from './sidebar-visibility';
import type { SidebarLinkPlacement } from './sidebar-visibility';
import type { CustomizeLinkGripProps } from './use-customize-link-move';
import { Button } from '@/ds/components/Button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select';
import { Txt } from '@/ds/components/Txt';
import { IconDotGrid2x3 } from '@/ds/icons/central/IconDotGrid2x3';
import { cn } from '@/lib/utils';

/** Keyboard moves from the grip. Past a group's first or last row they cross into the next group. */
export type SidebarCustomizeRowMoves = {
  up?: () => void;
  down?: () => void;
};

/** One link in Customize sidebar: a grip to drag it (or move it with ↑ ↓), and where it shows. */
export function SidebarCustomizeRow({
  item,
  index,
  gripProps,
  moves,
  dimmed,
  focusGrip,
  onGripFocused,
  onPlacementChange,
}: {
  item: SidebarLayoutLink;
  index: number;
  /** Unset when the sidebar can't be rearranged. */
  gripProps?: CustomizeLinkGripProps;
  moves: SidebarCustomizeRowMoves;
  /** It's being dragged; the copy under the pointer shows where it's going. */
  dimmed: boolean;
  /** The grip moved this row with a key; keep focus on it where it now sits. */
  focusGrip: boolean;
  onGripFocused: () => void;
  onPlacementChange: (placement: SidebarLinkPlacement) => void;
}) {
  const { link, placement } = item;
  const gripRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!focusGrip) return;
    gripRef.current?.focus();
    onGripFocused();
  }, [focusGrip, onGripFocused]);

  return (
    <div
      data-customize-row
      data-index={index}
      // On a narrow screen the select wraps under the name rather than squeezing it out.
      className={cn('flex min-h-8 flex-wrap items-center gap-x-2.5 gap-y-1 py-0.5', dimmed && 'opacity-40')}
    >
      {gripProps ? (
        <Button
          ref={gripRef}
          variant="ghost"
          size="icon-sm"
          aria-label={`Move ${link.name}`}
          tooltip="Drag, or press ↑ ↓"
          className="-ml-1.5 shrink-0 cursor-grab active:cursor-grabbing"
          {...gripProps}
          onKeyDown={event => {
            const move = { ArrowUp: moves.up, ArrowDown: moves.down }[event.key];
            if (!move) return;
            event.preventDefault();
            move();
          }}
        >
          <IconDotGrid2x3 />
        </Button>
      ) : null}
      <span aria-hidden="true" className="flex shrink-0 text-muted-foreground [&_svg]:size-icon-md">
        {link.icon}
      </span>
      <Txt as="span" variant="body-sm" className="min-w-24 flex-1 truncate">
        {link.name}
      </Txt>
      <Select
        value={placement}
        onValueChange={next => {
          if (isSidebarLinkPlacement(next)) onPlacementChange(next);
        }}
      >
        <SelectTrigger
          size="sm"
          variant="ghost"
          className="ml-auto w-40 shrink-0 sm:w-44"
          aria-label={`${link.name} placement`}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {sidebarLinkPlacements.map(option => (
            <SelectItem key={option} value={option}>
              {sidebarLinkPlacementLabels[option]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
