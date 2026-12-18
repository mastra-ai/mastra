import type { ScheduleTriggerResponse } from '@mastra/client-js';
import { DataList } from '@mastra/playground-ui/components/DataList';
import type { useDataListKeyboard } from '@mastra/playground-ui/components/DataList';
import { RelativeTimestamp } from '@mastra/playground-ui/components/RelativeTimestamp';
import { Tooltip, TooltipContent, TooltipTrigger } from '@mastra/playground-ui/components/Tooltip';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { IconExclamationTriangle } from '@mastra/playground-ui/icons/central/IconExclamationTriangle';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { formatDuration } from '@mastra/playground-ui/utils/duration';
import { WorkflowRunStatusInline } from './workflow-run-status-inline';

// Warn when the scheduler published noticeably late (>30s) but skip cases where
// the row is almost certainly stale (paused schedule, long downtime, clock skew).
const DRIFT_WARN_MIN_MS = 30_000;
const DRIFT_WARN_MAX_MS = 5 * 60_000;

export interface ScheduleTriggerRowProps {
  trigger: ScheduleTriggerResponse;
  /** The run's page. Without it the row is plain text. */
  runLink?: string;
  rowProps: ReturnType<ReturnType<typeof useDataListKeyboard>['getRowProps']>;
}

export function ScheduleTriggerRow({ trigger, runLink, rowProps }: ScheduleTriggerRowProps) {
  const { Link } = useLinkComponent();

  const driftMs = trigger.actualFireAt - trigger.scheduledFireAt;
  const driftValue = formatDuration(driftMs, { signed: true });
  const isPublishFailure = trigger.outcome === 'failed';
  const errorMessage = isPublishFailure ? trigger.error : trigger.run?.error;
  const absDrift = Math.abs(driftMs);
  const showDriftWarning = !isPublishFailure && absDrift > DRIFT_WARN_MIN_MS && absDrift <= DRIFT_WARN_MAX_MS;

  const runIdLabel = (
    <Txt as="span" variant="caption" font="mono" tone={runLink ? 'ink' : 'muted'} wrap="nowrap">
      {trigger.runId}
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
          ) : trigger.run ? (
            <WorkflowRunStatusInline status={trigger.run.status} />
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
          {trigger.actualFireAt ? <RelativeTimestamp value={trigger.actualFireAt} /> : '—'}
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
        {trigger.run ? (
          <Txt as="span" variant="body-sm" font="mono">
            {formatDuration(trigger.run.durationMs) || '—'}
          </Txt>
        ) : (
          <span className="text-muted-foreground">—</span>
        )}
      </DataList.Cell>
      <DataList.Cell> </DataList.Cell>
    </>
  );

  if (!runLink) return <DataList.RowStatic>{cells}</DataList.RowStatic>;
  return (
    <DataList.RowLink to={runLink} LinkComponent={Link} {...rowProps}>
      {cells}
    </DataList.RowLink>
  );
}
