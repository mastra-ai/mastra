import type { DragPayload } from './board-drag';
import { PhaseIcon } from './board-icons';
import type { BoardStageId, PhaseLook } from './board-icons';
import { PhaseHeadingIcon, PhaseHeadingName } from './phase-heading';
import type { PhaseHeadingEdits } from './phase-heading';

import { useBoardDropZone } from './use-board-drop-zone';
import { Badge } from '@/ds/components/Badge';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/utils/cn';

/** Header cells and card lanes share this so the two rows stay column-aligned. */
function columnWidthClass(collapsed: boolean): string {
  return cn('min-w-0 shrink-0 transition-[width] motion-reduce:transition-none', collapsed ? 'w-14' : 'w-80');
}

/** A column's share of the board's cards, as a ring and its count. */
export function BoardColumnTaskBadge({ count, total, label }: { count: number; total: number; label: string }) {
  const circumference = 2 * Math.PI * 5;
  const ratio = total === 0 ? 0 : Math.min(count / total, 1);
  const dashOffset = circumference * (1 - ratio);

  return (
    <Badge
      size="sm"
      shape="pill"
      numeric
      aria-label={`${count} of ${total} visible board tasks in ${label}`}
      title={`${count} of ${total} visible board tasks`}
      icon={
        // Starts at 12 o'clock: the ring is drawn from the right, so it turns a quarter back.
        <svg viewBox="0 0 14 14" className="-rotate-90" aria-hidden>
          <circle cx="7" cy="7" r="5" fill="none" strokeWidth="2" className="stroke-border" />
          <circle
            cx="7"
            cy="7"
            r="5"
            fill="none"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            className="stroke-foreground transition-[stroke-dashoffset] motion-reduce:transition-none"
          />
        </svg>
      }
    >
      <span aria-hidden>{count}</span>
    </Badge>
  );
}

export function BoardColumnHeader({
  phase,
  stage,
  label,
  edits,
  taskCount,
  badge,
  collapsed,
  hovered,
  headerAction,
  headerExtras,
}: {
  stage: BoardStageId;
  label: string;
  /** Makes the phase's icon and name editable; absent for someone who can't edit the board. */
  edits?: PhaseHeadingEdits;
  taskCount: number;
  /** What the phase's icon is drawn from: its stored icon and its kind. */
  phase?: PhaseLook;
  /** Beside the label of an open column: `BoardColumnTaskBadge`, or a skeleton while the cards load. */
  badge?: React.ReactNode;
  collapsed: boolean;
  /** The pointer is over this column, header or cards; reveals `headerAction`. */
  hovered: boolean;
  /** Opens the composer down a collapsed column, under its label. */
  headerAction?: React.ReactNode;
  headerExtras?: React.ReactNode;
}) {
  if (collapsed) {
    return (
      <div
        data-board-stage={stage}
        data-hovered={hovered || undefined}
        data-collapsed
        className={cn(columnWidthClass(true), 'group/column relative flex min-h-8 items-center justify-center')}
      >
        <Txt as="span" variant="meta" tone="muted" aria-hidden numeric>
          {taskCount}
        </Txt>
        <div className="absolute top-full left-1/2 flex -translate-x-1/2 flex-col items-center gap-2 py-1">
          {/* The collapsed column reads its name top to bottom; the wrapper turns the line, the Txt keeps its role. */}
          <div className={cn('[writing-mode:vertical-rl]', !edits && 'pointer-events-none')}>
            <Txt tone="muted" as="h2" variant="label" wrap="nowrap" className="m-0">
              {edits ? <PhaseHeadingName label={label} edits={edits} side="right" /> : label}
            </Txt>
          </div>
          {headerExtras}
          {headerAction}
        </div>
      </div>
    );
  }

  return (
    <div
      data-board-stage={stage}
      className={cn(columnWidthClass(false), 'flex min-h-8 items-start justify-between gap-2')}
    >
      <div className="flex h-8 min-w-0 items-center gap-2">
        {edits ? (
          <>
            <PhaseHeadingIcon label={label} phase={phase} edits={edits} />
            <Txt tone="muted" as="h2" variant="label" className="m-0 min-w-0">
              <PhaseHeadingName label={label} edits={edits} />
            </Txt>
          </>
        ) : (
          <>
            <PhaseIcon kind={phase?.kind} icon={phase?.icon} />
            <Txt tone="muted" as="h2" variant="label" truncate className="m-0">
              {label}
            </Txt>
          </>
        )}
        {badge}
      </div>
      {headerExtras && <div className="flex h-8 shrink-0 items-center gap-1">{headerExtras}</div>}
    </div>
  );
}

export function BoardColumn({
  stage,
  label,
  collapsed,
  hovered,
  action,
  onDrop,
  children,
}: {
  stage: BoardStageId;
  label: string;
  collapsed: boolean;
  hovered: boolean;
  /** Opens the composer, above the cards so it scrolls with them; shown while `hovered`. */
  action?: React.ReactNode;
  onDrop: (payload: DragPayload, toStage: BoardStageId) => void;
  children: React.ReactNode;
}) {
  const dropZone = useBoardDropZone({ stage, onDrop });

  return (
    <section
      aria-label={collapsed ? `${label}, empty` : label}
      data-testid={`board-column-${stage}`}
      data-board-stage={stage}
      data-hovered={hovered || undefined}
      className={cn(
        columnWidthClass(collapsed),
        'group/column',
        'flex flex-col rounded-lg transition-[width,background-color] motion-reduce:transition-none',
        dropZone.isDragOver && 'bg-background ring-1 ring-border',
      )}
      {...dropZone.dropZoneProps}
    >
      {!collapsed && <div className="mb-1 h-4 shrink-0">{action}</div>}
      <div className="flex min-h-16 flex-1 flex-col gap-3 pb-2">{collapsed ? null : children}</div>
    </section>
  );
}
