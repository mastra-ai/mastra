import { EntityType } from '@mastra/core/observability';
import type { TraceVolumeData } from '@mastra/react/hooks/metrics';
import type { ReactNode } from 'react';
import { CHART_COLORS } from '../lib/chart-colors';
import { formatCount, formatPercent } from '../lib/chart-format';
import { OpenErrorsInLogsButton, OpenInTracesButton } from './card-action-buttons';
import { ChartArea } from './chart-area';
import { ChartCard } from './chart-card';
import type { ChartCardProps } from './chart-card';
import { ShareBar } from '@/ds/components/ShareBar';
import type { ShareBarRow } from '@/ds/components/ShareBar';

export type TraceVolumeEntity = 'agents' | 'workflows' | 'tools';

const ROOT_ENTITY: Record<TraceVolumeEntity, EntityType> = {
  agents: EntityType.AGENT,
  workflows: EntityType.WORKFLOW_RUN,
  tools: EntityType.TOOL,
};
const COLUMNS = [{ label: 'Error rate' }];

const TITLE: Record<TraceVolumeEntity, string> = {
  agents: 'Agent runs',
  workflows: 'Workflow runs',
  tools: 'Tool calls',
};

const VIEWS = [
  { value: 'agents', label: TITLE.agents },
  { value: 'workflows', label: TITLE.workflows },
  { value: 'tools', label: TITLE.tools },
] as const;

const errorRate = (errors: number, runs: number) => formatPercent(runs > 0 ? errors / runs : 0);

export type TraceVolumeCardProps = {
  /** The entity whose runs the card ranks, picked from the title. */
  entity: TraceVolumeEntity;
  onEntityChange: (entity: TraceVolumeEntity) => void;
  /** Called from the "View in Traces" button with the entity type of the open tab. */
  onViewTraces?: (entityType: EntityType) => void;
  /** Called from the "View errors in Logs" button with the entity type of the open tab. */
  onViewErrors?: (entityType: EntityType) => void;
  /** `traceVolumeTotal(volume, entity)` once the runs have loaded; `<ChartCardTotalSkeleton />` while they load. */
  total?: ChartCardProps['total'];
  /**
   * `TraceVolumeCardBody` once the runs have loaded, `TraceVolumeCardBodySkeleton` while they load, a
   * `ChartCardError` on failure.
   */
  children: ReactNode;
};

/**
 * Runs per agent, workflow or tool, ranked, with each one's error rate. The host renders this one card
 * in every state, so its entity menu and buttons stay put while the runs load, and fills its body;
 * while a new range loads over them, it wraps the card in `CardUpdating`.
 */
export function TraceVolumeCard({
  entity,
  onEntityChange,
  onViewTraces,
  onViewErrors,
  total,
  children,
}: TraceVolumeCardProps) {
  const rootEntityType = ROOT_ENTITY[entity];
  return (
    <ChartCard
      title={TITLE[entity]}
      titleMenu={{ value: entity, onValueChange: onEntityChange, options: VIEWS }}
      actions={
        (onViewTraces || onViewErrors) && (
          <>
            {onViewTraces && <OpenInTracesButton onClick={() => onViewTraces(rootEntityType)} />}
            {onViewErrors && <OpenErrorsInLogsButton onClick={() => onViewErrors(rootEntityType)} />}
          </>
        )
      }
      total={total}
    >
      {children}
    </ChartCard>
  );
}

export type TraceVolumeCardBodyProps = {
  /** Runs per entity, from `useTraceVolumeMetrics`. */
  volume: TraceVolumeData;
  entity: TraceVolumeEntity;
  /** Called with the entity type of the open tab and the clicked row's name. */
  onEntityClick?: (entityType: EntityType, name: string) => void;
};

/** The ranked runs once they have loaded; a row opens its traces. */
export function TraceVolumeCardBody({ volume, entity, onEntityClick }: TraceVolumeCardBodyProps) {
  const rootEntityType = ROOT_ENTITY[entity];
  const byEntity = { agents: volume.agentData, workflows: volume.workflowData, tools: volume.toolData };
  const source = byEntity[entity];
  const rows: ShareBarRow[] = source.map(r => ({
    key: r.name,
    label: r.name,
    share: r.completed + r.errors,
    value: formatCount(r.completed + r.errors),
    cells: [errorRate(r.errors, r.completed + r.errors)],
    onClick: onEntityClick && (() => onEntityClick(rootEntityType, r.name)),
  }));
  const errorsOf = new Map(source.map(r => [r.name, r.errors]));

  return (
    <ChartArea>
      <ShareBar
        key={entity}
        rows={rows}
        columns={COLUMNS}
        valueLabel="Runs"
        color={CHART_COLORS.sky}
        other={rest => {
          const errors = rest.reduce((sum, r) => sum + (errorsOf.get(r.key) ?? 0), 0);
          const runs = rest.reduce((sum, r) => sum + r.share, 0);
          return { value: formatCount(runs), cells: [errorRate(errors, runs)] };
        }}
        emptyState="No runs in this range."
      />
    </ChartArea>
  );
}

/** The ranked runs while the host loads them. */
export function TraceVolumeCardBodySkeleton({ entity }: Pick<TraceVolumeCardBodyProps, 'entity'>) {
  return (
    <ChartArea>
      <ShareBar key={entity} rows={[]} columns={COLUMNS} valueLabel="Runs" color={CHART_COLORS.sky} isLoading />
    </ChartArea>
  );
}
