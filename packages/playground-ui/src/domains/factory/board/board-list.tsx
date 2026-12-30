import type { ReactNode } from 'react';
import type { DragPayload } from './board-drag';
import { PhaseIcon } from './board-icons';
import type { BoardStageId, PhaseLook } from './board-icons';
import { BOARD_LIST_GROUP_HEADER_LAYOUT_CLASS } from './board-layout';
import { PhaseHeadingIcon, PhaseHeadingName, PhaseHeadingPill } from './phase-heading';
import type { PhaseHeadingEdits } from './phase-heading';
import { useBoardDropZone } from './use-board-drop-zone';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ds/components/Collapsible';
import { DataList } from '@/ds/components/DataList';

import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/utils/cn';

export const SPANS_LIST_GRID = 'col-span-full grid grid-cols-subgrid';

/** Each row lays out its own columns, so one wide action or badge never narrows every other title. */
export function BoardList({ children }: { children: ReactNode }) {
  return (
    <DataList columns="minmax(0,1fr)" variant="light" fit="container" scrollable={false} aria-label="Board stages">
      {children}
    </DataList>
  );
}

export function BoardListGroup({
  stage,
  label,
  phase,
  edits,
  count,
  countLabel,
  action,
  extras,
  open,
  onOpenChange,
  onDrop,
  children,
}: {
  stage: BoardStageId;
  label: string;
  /** What the phase's icon and pill are drawn from: its stored icon and its kind. */
  phase?: PhaseLook;
  /** Makes the phase's icon and name editable; absent for someone who can't edit the board. */
  edits?: PhaseHeadingEdits;
  /** In the pill, after the label: a `PhaseTaskCount`, or a skeleton while the cards load. */
  count: ReactNode;
  /** The count as the group's toggle announces it, once it is known. */
  countLabel?: string;
  action?: ReactNode;
  extras?: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDrop: (payload: DragPayload, toStage: BoardStageId) => void;
  children: ReactNode;
}) {
  const dropZone = useBoardDropZone({ stage, onDrop });
  const toggleLabel = countLabel === undefined ? label : `${label}, ${countLabel}`;

  return (
    <Collapsible
      render={<DataList.Group />}
      open={open}
      onOpenChange={onOpenChange}
      aria-label={label}
      data-testid={`board-column-${stage}`}
      {...dropZone.dropZoneProps}
    >
      <div
        className={cn(
          'col-span-full transition-colors motion-reduce:transition-none',
          BOARD_LIST_GROUP_HEADER_LAYOUT_CLASS,
          dropZone.isDragOver && 'bg-fill-hover',
        )}
      >
        {edits ? (
          // The toggle is only the chevron, its hit area the rest of the header: the icon and the name, on top of it,
          // are buttons of their own.
          <div className="relative isolate flex min-w-0 flex-1 items-center gap-1.5">
            <PhaseHeadingPill phase={phase}>
              <PhaseHeadingIcon label={label} phase={phase} edits={edits} className="relative z-10" />
              <Txt as="h2" variant="label" tone="ink" className="m-0 min-w-0">
                <PhaseHeadingName label={label} edits={edits} className="relative z-10" />
              </Txt>
              {count}
            </PhaseHeadingPill>
            <CollapsibleTrigger aria-label={toggleLabel} className="after:absolute after:inset-x-0 after:-inset-y-1">
              <DisclosureChevron direction="right" tone="muted" className="size-3.5" />
            </CollapsibleTrigger>
          </div>
        ) : (
          <h2 className="m-0 min-w-0 flex-1">
            <CollapsibleTrigger aria-label={toggleLabel} className="max-w-full">
              <PhaseHeadingPill phase={phase}>
                <PhaseIcon kind={phase?.kind} icon={phase?.icon} decorative />
                <Txt as="span" variant="label" tone="ink" truncate>
                  {label}
                </Txt>
                {count}
              </PhaseHeadingPill>
              <DisclosureChevron direction="right" tone="muted" className="size-3.5" />
            </CollapsibleTrigger>
          </h2>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {extras}
          {action}
        </div>
      </div>
      <CollapsibleContent
        keepMounted
        subgrid
        // Clip during the collapse animation, then let the first/last row's activity halo extend beyond the panel.
        render={<div className="data-open:not-data-starting-style:overflow-visible" />}
      >
        <div className={cn(SPANS_LIST_GRID, 'gap-y-px [&>:not(.data-list-row)]:col-span-full')}>{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}
