import type { ScheduleTriggerResponse } from '@mastra/client-js';
import type { ReactNode } from 'react';
import { WorkflowRunStatusInline } from './workflow-run-status-inline';
import { TracesListLoadingMore } from '@/domains/traces/components/traces-list/traces-list-loading-more';
import { DataList, DataListSkeleton, useDataListKeyboard } from '@/ds/components/DataList';
import { RelativeTimestamp } from '@/ds/components/RelativeTimestamp';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { Txt } from '@/ds/components/Txt';
import { IconExclamationTriangle } from '@/ds/icons/central/IconExclamationTriangle';
import { useLinkComponent } from '@/lib/framework';
import { formatDuration } from '@/utils/duration';

export interface ScheduleTriggersListProps {
  triggers: ScheduleTriggerResponse[];
  workflowId?: string;
  /** Under the rows: `ScheduleTriggersListLoadingMore` or `ScheduleTriggersListNextPage` while the host pages. */
  children?: ReactNode;
}

const COLUMNS = 'auto auto auto auto 1fr';

// Warn when the scheduler published noticeably late (>30s) but skip cases where
// the row is almost certainly stale (paused schedule, long downtime, clock skew).
const DRIFT_WARN_MIN_MS = 30_000;
const DRIFT_WARN_MAX_MS = 5 * 60_000;

export function ScheduleTriggersList({ triggers, workflowId, children }: ScheduleTriggersListProps) {
  const { Link, paths } = useLinkComponent();

  const isTriggerLinked = (t: ScheduleTriggerResponse) => Boolean(workflowId && t.runId && t.outcome !== 'failed');
  const interactiveCount = triggers.filter(isTriggerLinked).length;
  const { containerRef, getRowProps } = useDataListKeyboard({ count: interactiveCount });
  let interactiveIndex = -1;

  if (triggers.length === 0) {
    return (
      <div className="p-4">
        <Txt variant="body" tone="muted">
          No trigger history yet.
        </Txt>
      </div>
    );
  }

  return (
    <DataList columns={COLUMNS} className="min-w-0" scrollRef={containerRef}>
      <DataList.Top>
        <DataList.TopCell>Run</DataList.TopCell>
        <DataList.TopCell>Status</DataList.TopCell>
        <DataList.TopCell>Started</DataList.TopCell>
        <DataList.TopCell>Duration</DataList.TopCell>
        <DataList.TopCell> </DataList.TopCell>
      </DataList.Top>

      {triggers.map(t => {
        const driftMs = t.actualFireAt - t.scheduledFireAt;
        const driftValue = formatDuration(driftMs, { signed: true });
        const isPublishFailure = t.outcome === 'failed';
        const errorMessage = isPublishFailure ? t.error : t.run?.error;
        const absDrift = Math.abs(driftMs);
        const showDriftWarning = !isPublishFailure && absDrift > DRIFT_WARN_MIN_MS && absDrift <= DRIFT_WARN_MAX_MS;

        const rowKey = `${t.scheduleId}-${t.runId}-${t.actualFireAt}`;
        const isLinked = isTriggerLinked(t);
        if (isLinked) interactiveIndex += 1;
        const runIdLabel = (
          <Txt as="span" variant="caption" font="mono" tone={isLinked ? 'ink' : 'muted'} wrap="nowrap">
            {t.runId}
          </Txt>
        );

        const cells = (
          <>
            <DataList.Cell>{runIdLabel}</DataList.Cell>

            <DataList.Cell>
              <span className="inline-flex items-center gap-2">
                {isPublishFailure ? (
                  <span className="inline-flex items-center gap-1.5">
                    <IconExclamationTriangle tone="destructive" className="size-icon-sm" />
                    <Txt as="span" variant="caption" tone="destructive" wrap="nowrap">
                      publish failed
                    </Txt>
                  </span>
                ) : t.run ? (
                  <WorkflowRunStatusInline status={t.run.status} />
                ) : (
                  <Txt as="span" variant="caption" tone="muted" wrap="nowrap">
                    pending
                  </Txt>
                )}
                {errorMessage ? (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="inline-flex text-destructive-foreground">
                        <IconExclamationTriangle className="size-icon-sm" />
                      </span>
                    </TooltipTrigger>
                    <TooltipContent>{errorMessage}</TooltipContent>
                  </Tooltip>
                ) : null}
              </span>
            </DataList.Cell>

            <DataList.Cell>
              <span className="inline-flex items-center gap-2 whitespace-nowrap">
                {t.actualFireAt ? <RelativeTimestamp value={t.actualFireAt} /> : '—'}
                {showDriftWarning ? (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="inline-flex text-info-indicator">
                        <IconExclamationTriangle className="size-icon-sm" />
                      </span>
                    </TooltipTrigger>
                    <TooltipContent>Published {driftValue} after the scheduled fire time</TooltipContent>
                  </Tooltip>
                ) : null}
              </span>
            </DataList.Cell>

            <DataList.Cell>
              {t.run ? (
                <Txt as="span" variant="body-sm" font="mono">
                  {formatDuration(t.run.durationMs) || '—'}
                </Txt>
              ) : (
                <span className="text-muted-foreground">—</span>
              )}
            </DataList.Cell>
            <DataList.Cell> </DataList.Cell>
          </>
        );

        return isLinked && workflowId && t.runId ? (
          <DataList.RowLink
            key={rowKey}
            to={paths.workflowRunLink(workflowId, t.runId)}
            LinkComponent={Link}
            {...getRowProps(interactiveIndex)}
          >
            {cells}
          </DataList.RowLink>
        ) : (
          <DataList.RowStatic key={rowKey}>{cells}</DataList.RowStatic>
        );
      })}
      {children}
    </DataList>
  );
}

/** The list's place while the host loads its first page. */
export function ScheduleTriggersListSkeleton() {
  return (
    <div role="status" aria-label="Loading trigger history" className="min-w-0">
      <DataListSkeleton columns={COLUMNS} />
    </div>
  );
}

/** The end of the list while the host has another page to load. */
export function ScheduleTriggersListNextPage({
  setEndOfListElement,
}: {
  /** Observes the end of the list; the host loads the next page once it scrolls into view. */
  setEndOfListElement: (element: HTMLDivElement | null) => void;
}) {
  return <DataList.NextPageLoading hasMore setEndOfListElement={setEndOfListElement} />;
}

/** Under the rows while the host loads the next page. */
export function ScheduleTriggersListLoadingMore() {
  return <TracesListLoadingMore label="Loading more triggers" />;
}
