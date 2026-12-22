import type { BreakdownRow, BreakdownTab, ChangeMetric, PreviousFigures } from '../../lib/breakdown';
import { hasErrors, hasUsage, rowChange } from '../../lib/breakdown';
import { DASH, comparedLabel, countDescription, showsProject, volumeLabel } from '../../lib/breakdown-table';
import { formatCount, formatDuration, formatPercent } from '../../lib/chart-format';
import { BreakdownChangeCell } from './breakdown-change-cell';
import { BreakdownChangeDescription } from './breakdown-change-description';
import { BreakdownCostCell } from './breakdown-cost-cell';
import { BreakdownFigure } from './breakdown-figure';
import { BreakdownRowName } from './breakdown-row-name';
import { BreakdownText } from './breakdown-text';
import type { MetricsTableColumn } from '@/ds/components/MetricsTable';

/** The first column's header: what each row is. */
export const BREAKDOWN_NAME_HEADER: Record<BreakdownTab, string> = {
  projects: 'Project',
  agents: 'Agent',
  workflows: 'Workflow',
  tools: 'Tool',
  models: 'Model',
  threads: 'Thread',
  environments: 'Environment',
};

export type BreakdownColumnsOptions = {
  tab: BreakdownTab;
  byProject: boolean;
  window: { start: Date; end: Date };
  metric: ChangeMetric;
  /** The previous window's figures per row; `undefined` until they answer, so % Change shows a dash. */
  previous?: Map<string, PreviousFigures>;
  /** Display name for a project id; ids show as they are without it. */
  projectLabel?: (projectId: string) => string;
};

/** A tab's columns: name, project and resource where they apply, errors and latency, usage, volume and % Change. */
export function breakdownColumns({
  tab,
  byProject,
  window,
  metric,
  previous,
  projectLabel,
}: BreakdownColumnsOptions): MetricsTableColumn<BreakdownRow>[] {
  const changeOf = (row: BreakdownRow) => (previous ? rowChange(row, previous.get(row.key), metric) : undefined);
  const projectName = (row: BreakdownRow) => {
    if (!row.projectId) return DASH;
    return projectLabel?.(row.projectId) ?? row.projectId;
  };

  const nameColumn: MetricsTableColumn<BreakdownRow> = {
    id: 'name',
    header: BREAKDOWN_NAME_HEADER[tab],
    width: 'minmax(12rem,3fr)',
    cell: row => <BreakdownRowName tab={tab} row={row} />,
  };
  const projectColumn: MetricsTableColumn<BreakdownRow> = {
    id: 'project',
    header: 'Project',
    width: 'minmax(8rem,2fr)',
    cell: row => <BreakdownText text={projectName(row)} />,
  };
  const resourceColumn: MetricsTableColumn<BreakdownRow> = {
    id: 'resource',
    header: 'Resource',
    width: 'minmax(6rem,1fr)',
    cell: row => <BreakdownText text={row.resource ?? DASH} />,
  };
  const errorColumns: MetricsTableColumn<BreakdownRow>[] = [
    {
      id: 'errorRate',
      header: 'Errors',
      align: 'end',
      sortValue: row => row.errorRate,
      cell: row => (
        <BreakdownFigure muted>{row.errorRate === undefined ? DASH : formatPercent(row.errorRate)}</BreakdownFigure>
      ),
    },
    {
      id: 'p95',
      header: 'P95 latency',
      align: 'end',
      sortValue: row => row.p95,
      cell: row => <BreakdownFigure muted>{row.p95 === undefined ? DASH : formatDuration(row.p95)}</BreakdownFigure>,
    },
  ];
  const usageColumns: MetricsTableColumn<BreakdownRow>[] = [
    {
      id: 'tokens',
      header: 'Tokens',
      align: 'end',
      sortValue: row => row.tokens,
      cell: row => <BreakdownFigure muted>{row.tokens === undefined ? DASH : formatCount(row.tokens)}</BreakdownFigure>,
    },
    {
      id: 'cost',
      header: 'Cost',
      align: 'end',
      sortValue: row => row.cost,
      cell: row => (
        <BreakdownFigure muted>
          <BreakdownCostCell row={row} />
        </BreakdownFigure>
      ),
    },
  ];
  const countColumn: MetricsTableColumn<BreakdownRow> = {
    id: 'count',
    header: volumeLabel(tab),
    align: 'end',
    description: countDescription(tab),
    sortValue: row => row.count,
    cell: row => <BreakdownFigure>{formatCount(row.count)}</BreakdownFigure>,
  };
  const changeColumn: MetricsTableColumn<BreakdownRow> = {
    id: 'change',
    header: '% Change',
    align: 'end',
    description: <BreakdownChangeDescription window={window} label={comparedLabel(tab, metric)} />,
    // Sorted by the change shown: biggest rise first, biggest fall first the other way. New rows
    // have no change to rank, so they sort last.
    sortValue: row => changeOf(row)?.change,
    cell: row => (
      <BreakdownFigure>
        <BreakdownChangeCell change={changeOf(row)} metric={metric} />
      </BreakdownFigure>
    ),
  };
  return [
    nameColumn,
    ...(showsProject(tab, byProject) ? [projectColumn] : []),
    ...(tab === 'threads' ? [resourceColumn] : []),
    ...(hasErrors(tab) ? errorColumns : []),
    ...(hasUsage(tab) ? usageColumns : []),
    countColumn,
    changeColumn,
  ];
}
