import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { Txt } from '@/ds/components/Txt';
import { IconHourglass } from '@/ds/icons/central/IconHourglass';
import type { LinkComponent } from '@/ds/types/link-component';

export interface RunQueueMenuRun {
  id: string;
  /** Its place in its lane's queue; a run already going has none. */
  position?: number;
  title: string;
  details: string[];
  /** Since when it waits; a run already going has none. */
  queuedSince?: { dateTime: string; label: string };
  /** Opens the card; a run whose card left the board has none. */
  href?: string;
}

export interface RunQueueMenuProps {
  /** Runs going now, on every server and host. */
  runningCount?: number;
  queuedCount: number;
  /** Runs going, oldest first; may list fewer than `runningCount`. */
  running?: RunQueueMenuRun[];
  replies: RunQueueMenuRun[];
  automated: RunQueueMenuRun[];
  /** Slot usage lines; omitted when the host does not report its run slots. */
  slotLines?: string[];
  LinkComponent?: LinkComponent;
}

/**
 * How many runs are going and how many wait, opening the list: the runs going, then the waiting
 * ones oldest first, people's replies first, since they are claimed ahead of automated runs.
 */
export function RunQueueMenu({
  runningCount = 0,
  queuedCount,
  running = [],
  replies,
  automated,
  slotLines = [],
  LinkComponent: Link = 'a',
}: RunQueueMenuProps) {
  if (runningCount === 0 && queuedCount === 0) return null;
  const unlistedRunning = runningCount - running.length;
  const unlistedQueued = queuedCount - replies.length - automated.length;
  const counts = [
    ...(runningCount > 0 ? [`${runningCount} running`] : []),
    ...(queuedCount > 0 ? [`${queuedCount} queued`] : []),
  ];

  const renderRun = (run: RunQueueMenuRun) => {
    const row = (
      <>
        <span className="w-7 shrink-0 tabular-nums">{run.position === undefined ? null : `#${run.position}`}</span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate">{run.title}</span>
          <span className="flex min-w-0 gap-2">
            {run.details.map(detail => (
              <Txt key={detail} as="span" variant="caption" tone="muted" truncate>
                {detail}
              </Txt>
            ))}
            {run.queuedSince && (
              <Txt as="time" variant="caption" tone="muted" className="shrink-0" dateTime={run.queuedSince.dateTime}>
                {run.queuedSince.label}
              </Txt>
            )}
          </span>
        </span>
      </>
    );
    return run.href ? (
      <DropdownMenu.Item key={run.id} render={<Link href={run.href} />}>
        {row}
      </DropdownMenu.Item>
    ) : (
      <DropdownMenu.Item key={run.id} disabled>
        {row}
      </DropdownMenu.Item>
    );
  };

  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        variant="ghost"
        size="sm"
        aria-label={counts.join(', ')}
        tooltip={slotLines[0] ?? 'Runs going and runs waiting for a run slot'}
      >
        <IconHourglass aria-hidden />
        {counts.map(count => (
          <span key={count} className="tabular-nums">
            {count}
          </span>
        ))}
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="end" className="w-[min(24rem,calc(100vw-1.5rem))]">
        {running.length > 0 && <DropdownMenu.Label>Running</DropdownMenu.Label>}
        {running.map(renderRun)}
        {unlistedRunning > 0 && <DropdownMenu.Label>And {unlistedRunning} more running</DropdownMenu.Label>}
        {replies.length > 0 && <DropdownMenu.Label>Replies waiting</DropdownMenu.Label>}
        {replies.map(renderRun)}
        {automated.length > 0 && <DropdownMenu.Label>Waiting for a run slot, oldest first</DropdownMenu.Label>}
        {automated.map(renderRun)}
        {unlistedQueued > 0 && <DropdownMenu.Label>And {unlistedQueued} more waiting</DropdownMenu.Label>}
        {slotLines.length > 0 && (
          <>
            <DropdownMenu.Separator />
            {slotLines.map(line => (
              <DropdownMenu.Label key={line}>{line}</DropdownMenu.Label>
            ))}
          </>
        )}
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
