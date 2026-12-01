import type { DraggableProvidedDragHandleProps } from '@hello-pangea/dnd';
import type { SidebarLayoutLink } from './sidebar-layout';
import { isSidebarLinkPlacement, sidebarLinkPlacementLabels, sidebarLinkPlacements } from './sidebar-visibility';
import type { SidebarLinkPlacement } from './sidebar-visibility';
import { Button } from '@/ds/components/Button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select';
import { Txt } from '@/ds/components/Txt';
import { IconChevronDownMedium } from '@/ds/icons/central/IconChevronDownMedium';
import { IconChevronTopMedium } from '@/ds/icons/central/IconChevronTopMedium';
import { IconDotGrid2x3 } from '@/ds/icons/central/IconDotGrid2x3';

/** Moves without dragging. Past a group's first or last row they cross into the next group, so a keyboard can too. */
export type SidebarCustomizeRowMoves = {
  up?: () => void;
  down?: () => void;
};

/** One link in Customize sidebar: a grip to drag it, where it shows, and moves that don't need a drag. */
export function SidebarCustomizeRow({
  item,
  dragHandleProps,
  moves,
  onPlacementChange,
}: {
  item: SidebarLayoutLink;
  dragHandleProps?: DraggableProvidedDragHandleProps | null;
  moves?: SidebarCustomizeRowMoves;
  onPlacementChange: (placement: SidebarLinkPlacement) => void;
}) {
  const { link, placement } = item;
  return (
    // On a narrow screen the controls wrap under the name rather than squeezing it out.
    <div className="flex min-h-8 flex-wrap items-center gap-x-2.5 gap-y-1">
      <span
        {...dragHandleProps}
        aria-label={`Move ${link.name}`}
        className="-ml-1 flex shrink-0 cursor-grab rounded-sm p-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-border-focus active:cursor-grabbing [&_svg]:size-icon-sm"
      >
        <IconDotGrid2x3 aria-hidden="true" />
      </span>
      <span aria-hidden="true" className="flex shrink-0 text-muted-foreground [&_svg]:size-icon-md">
        {link.icon}
      </span>
      <Txt as="span" variant="body-sm" className="min-w-24 flex-1 truncate">
        {link.name}
      </Txt>
      <span className="ml-auto flex shrink-0 items-center gap-0.5">
        <Select
          value={placement}
          onValueChange={next => {
            if (isSidebarLinkPlacement(next)) onPlacementChange(next);
          }}
        >
          <SelectTrigger
            size="sm"
            variant="ghost"
            className="w-40 shrink-0 sm:w-44"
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
        {moves ? (
          // Set apart from the placement select, whose own chevron would otherwise read as a third move button.
          <span className="ml-1.5 flex items-center gap-0.5">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Move ${link.name} up`}
              disabled={!moves.up}
              onClick={moves.up}
            >
              <IconChevronTopMedium />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Move ${link.name} down`}
              disabled={!moves.down}
              onClick={moves.down}
            >
              <IconChevronDownMedium />
            </Button>
          </span>
        ) : null}
      </span>
    </div>
  );
}
