import type { TraceUsageSummary } from '../trace-list-columns';
import { getSpanDurationMs } from '../utils/span-utils';
import { TraceStatusValue } from './trace-status-value';
import type { TraceStatusValueStatus } from './trace-status-value';
import { DataPanel } from '@/ds/components/DataPanel';
import { AgentIcon, WorkflowIcon } from '@/ds/icons';
import { IconArrowUpWall } from '@/ds/icons/central/IconArrowUpWall';
import { IconArrowWallDown } from '@/ds/icons/central/IconArrowWallDown';
import { IconCalendarClock4 } from '@/ds/icons/central/IconCalendarClock4';
import { IconDollar } from '@/ds/icons/central/IconDollar';
import { IconStopwatch } from '@/ds/icons/central/IconStopwatch';
import { formatCompactNumber, formatCost } from '@/lib/cost';
import { formatDate, formatTimestampPrecise } from '@/utils/date-format';
import { formatDuration, formatDurationPrecise } from '@/utils/duration';

/**
 * The timing, token and cost figures open their tooltips below them: they sit right under the trace
 * panel's header, whose title and actions a tooltip above would cover.
 */
const STATS_TOOLTIP_SIDE = 'bottom';

function formatEntityType(entityType: string): string {
  return entityType
    .split('_')
    .map(word => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join(' ');
}

function computeTraceStatus(span: { error?: unknown; endedAt?: Date | string | null }): TraceStatusValueStatus {
  if (span.error != null) return 'error';
  if (span.endedAt == null) return 'running';
  return 'success';
}

/** Lightweight root-span fields available from `useTraceLightSpans`. */
type RootSpanSummary = {
  entityId?: string | null;
  entityName?: string | null;
  entityType?: string | null;
  startedAt: Date | string;
  endedAt?: Date | string | null;
  error?: unknown;
  /** How the run ended, when its runtime recorded it. */
  outcome?: string | null;
};

export interface TraceEntityMetaProps {
  rootSpan: Pick<RootSpanSummary, 'entityId' | 'entityName' | 'entityType'>;
  /** Opens the entity (its agent or workflow); without it, the name is text. */
  onOpenEntity?: () => void;
}

/** The trace's root entity (agent, workflow…) as a `DataPanel.Meta` pill; renders nothing without a name or id. */
export function TraceEntityMeta({ rootSpan, onOpenEntity }: TraceEntityMetaProps) {
  const entityName = rootSpan.entityName || rootSpan.entityId;
  if (!entityName) return null;

  const entityType = rootSpan.entityType;
  const formattedEntityType = entityType ? formatEntityType(entityType) : 'Entity';
  const EntityIcon = entityType?.includes('workflow') ? WorkflowIcon : AgentIcon;

  return onOpenEntity ? (
    <DataPanel.Meta
      as="button"
      onClick={onOpenEntity}
      icon={<EntityIcon />}
      tooltip={`See ${formattedEntityType.toLowerCase()}`}
    >
      {entityName}
    </DataPanel.Meta>
  ) : (
    <DataPanel.Meta icon={<EntityIcon />} tooltip={formattedEntityType}>
      {entityName}
    </DataPanel.Meta>
  );
}

export interface TraceStatusMetaProps {
  rootSpan: Pick<RootSpanSummary, 'endedAt' | 'error' | 'outcome'>;
}

/** The trace's status badge as a `DataPanel.Meta` item: the run's recorded outcome, else its error-based status. */
export function TraceStatusMeta({ rootSpan }: TraceStatusMetaProps) {
  return (
    // `flush`: the badge is already a pill, so it sits flush with the panel's content edge.
    <DataPanel.Meta tooltip="Trace status" flush>
      <TraceStatusValue status={computeTraceStatus(rootSpan)} outcome={rootSpan.outcome} />
    </DataPanel.Meta>
  );
}

export interface TraceSummaryDescriptionProps extends TraceEntityMetaProps {
  rootSpan: RootSpanSummary;
  usage?: TraceUsageSummary;
  /** Leave the entity out when the caller renders `TraceEntityMeta` elsewhere. Defaults to `true`. */
  showEntity?: boolean;
  /** Leave the status out when the caller renders `TraceStatusMeta` elsewhere. Defaults to `true`. */
  showStatus?: boolean;
}

/** Compact trace metadata shown in the trace panel header. */
export function TraceSummaryDescription({
  rootSpan,
  usage,
  onOpenEntity,
  showEntity = true,
  showStatus = true,
}: TraceSummaryDescriptionProps) {
  const startedAt = rootSpan.startedAt ? new Date(rootSpan.startedAt) : null;
  const endedAt = rootSpan.endedAt ? new Date(rootSpan.endedAt) : null;
  const duration = formatDuration(getSpanDurationMs(startedAt, endedAt));
  const exactDuration = formatDurationPrecise(getSpanDurationMs(startedAt, endedAt));
  const startedAtTimestamp = formatDate(startedAt, 'time');
  const exactStartedAtTimestamp = formatTimestampPrecise(startedAt);

  return (
    <DataPanel.Metadata>
      {showEntity && <TraceEntityMeta rootSpan={rootSpan} onOpenEntity={onOpenEntity} />}
      {showStatus && <TraceStatusMeta rootSpan={rootSpan} />}
      {startedAtTimestamp && exactStartedAtTimestamp && (
        <DataPanel.Meta
          icon={<IconCalendarClock4 />}
          tooltip={`Started at ${exactStartedAtTimestamp}`}
          tooltipSide={STATS_TOOLTIP_SIDE}
        >
          {startedAtTimestamp}
        </DataPanel.Meta>
      )}
      {duration && exactDuration && (
        <DataPanel.Meta icon={<IconStopwatch />} tooltip={`Duration ${exactDuration}`} tooltipSide={STATS_TOOLTIP_SIDE}>
          {duration}
        </DataPanel.Meta>
      )}
      {usage && (
        <>
          <DataPanel.Meta icon={<IconArrowWallDown />} tooltip="Input tokens" tooltipSide={STATS_TOOLTIP_SIDE}>
            {usage.inputTokens === undefined ? '—' : formatCompactNumber(usage.inputTokens)}
          </DataPanel.Meta>
          <DataPanel.Meta icon={<IconArrowUpWall />} tooltip="Output tokens" tooltipSide={STATS_TOOLTIP_SIDE}>
            {usage.outputTokens === undefined ? '—' : formatCompactNumber(usage.outputTokens)}
          </DataPanel.Meta>
          <DataPanel.Meta icon={<IconDollar />} tooltip="Estimated cost" tooltipSide={STATS_TOOLTIP_SIDE}>
            {usage.estimatedCost === undefined ? '—' : formatCost(usage.estimatedCost, usage.costUnit)}
          </DataPanel.Meta>
        </>
      )}
    </DataPanel.Metadata>
  );
}
