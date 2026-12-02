'use client';

import type { ClientScoreRowData, DatasetExperimentResult } from '@mastra/client-js';
import type { ReactNode } from 'react';
import { ScoreReasonHoverCard } from './comparison/score-reason-hover-card';
import { ExperimentResultsListUsage } from './experiment-results-list-usage';
import { getResultErrorMessage, getResultOutputPreview } from '@/domains/experiments/utils/result-output';
import { ComputedTag } from '@/domains/observability';
import { ReviewStatusBadge } from '@/domains/review/components/review-status-badge';
import { Badge } from '@/ds/components/Badge';
import { DataList, useDataListKeyboard } from '@/ds/components/DataList';
import { Txt } from '@/ds/components/Txt';
import { IconGauge } from '@/ds/icons/central/IconGauge';
import { Icon } from '@/ds/icons/Icon';
import { ScorersIcon } from '@/ds/icons/ScorersIcon';
import { useLinkComponent } from '@/lib/framework';
import { formatDuration } from '@/utils/duration';

/**
 * Minimal shape shared by every surface that lists dataset items
 * (experiment results, review queue). `DatasetExperimentResult`
 * and the review `ReviewItem` both satisfy it.
 */
export type ExperimentResultsListItem = {
  id: string;
  itemId: string;
  input?: unknown;
  output?: unknown;
  targetType?: DatasetExperimentResult['targetType'];
  error?: unknown;
  status?: DatasetExperimentResult['status'] | null;
  tags?: string[] | null;
  /** Inline scores, used by the summary `scores` column. */
  scores?: Record<string, number> | Array<{ score: number | null }> | null;
  /** When the run started; with `completedAt`, drives the `duration` column. */
  startedAt?: string | Date | null;
  /** When the run finished; with `startedAt`, drives the `duration` column. */
  completedAt?: string | Date | null;
  /** Token usage and cost of the run's trace; drives the `cost` and `tokens` columns. */
  usage?: { inputTokens?: number; outputTokens?: number; estimatedCost?: number; costUnit?: string };
};

const USAGE_COLUMNS = new Set(['cost', 'tokens']);

const BUILT_IN_COLUMNS = new Set([
  'itemId',
  'id',
  'status',
  'input',
  'output',
  'error',
  'tags',
  'scores',
  'cost',
  'tokens',
  'duration',
]);

export type ExperimentResultsListColumn = {
  /** `itemId` (or `id`) | `status` | `input` | `tags` | `scores` | `cost` | `tokens` | `duration` | a scorer id */
  name: string;
  label: string;
  size: string;
};

export type ExperimentResultsListProps<T extends ExperimentResultsListItem> = {
  results: T[];
  featuredResultId: string | null;
  onResultClick: (resultId: string) => void;
  columns: ExperimentResultsListColumn[];
  /** Structurally narrowed to what the scorer cells read, so `ClientScoreRowData[]` fits. */
  scoresByItemId?: Record<string, Array<Pick<ClientScoreRowData, 'scorerId' | 'score' | 'reason'>>>;
  scorerIds?: string[];
  emptyMessage?: string;
  selectedIds?: Set<string>;
  onToggleSelect?: (resultId: string) => void;
  /** When provided with selection, renders a select-all checkbox in the header. */
  onToggleSelectAll?: () => void;
  /**
   * The Cost and Tokens cells of a row: `ExperimentResultsList.Usage` once the host has the usage,
   * `ExperimentResultsList.UsageSkeleton` while it loads it. Defaults to the usage carried by the result.
   */
  usage?: (result: T) => ReactNode;
  /** Under the rows: `ExperimentResultsList.NextPage` while the host has another page, `.LoadingMore` while it loads it. */
  children?: ReactNode;
};

/**
 * List component for experiment results - controlled by parent for selection state.
 */
export function ExperimentResultsList<T extends ExperimentResultsListItem>({
  results,
  featuredResultId,
  onResultClick,
  columns: requestedColumns,
  scoresByItemId,
  scorerIds,
  emptyMessage = 'No results yet',
  selectedIds,
  onToggleSelect,
  onToggleSelectAll,
  usage = result => <ExperimentResultsListUsage resultId={result.id} usage={result.usage} />,
  children,
}: ExperimentResultsListProps<T>) {
  const { Link: LinkComponent, paths } = useLinkComponent();
  const hasSelection = Boolean(selectedIds && onToggleSelect);
  // Only columns the body knows how to render get a track + header; otherwise
  // an unknown name would shift every following cell away from its header.
  // Cost and tokens render as one pair of cells, so one without the other is left out too.
  const hasUsagePair = requestedColumns.some(c => c.name === 'cost') && requestedColumns.some(c => c.name === 'tokens');
  const columns = requestedColumns.filter(
    c => (BUILT_IN_COLUMNS.has(c.name) && (hasUsagePair || !USAGE_COLUMNS.has(c.name))) || scorerIds?.includes(c.name),
  );
  const gridColumns = [hasSelection ? '2rem' : '', ...columns.map(c => c.size)].filter(Boolean).join(' ');
  const hasColumn = (name: string) => columns.some(col => col.name === name);
  const hasItemIdColumn = hasColumn('itemId') || hasColumn('id');
  const hasStatusColumn = hasColumn('status');
  const hasInputColumn = hasColumn('input');
  const hasOutputColumn = hasColumn('output');
  const hasErrorColumn = hasColumn('error');
  const hasTagsColumn = hasColumn('tags');
  const hasScoresColumn = hasColumn('scores');
  const hasDurationColumn = hasColumn('duration');
  const selectedVisibleCount = selectedIds ? results.filter(r => selectedIds.has(r.id)).length : 0;
  const isAllSelected = results.length > 0 && selectedVisibleCount === results.length;

  const { containerRef, getRowProps } = useDataListKeyboard({ count: results.length });

  // Scorer columns get the scorers icon (matching the sidebar nav) plus a
  // link to the scorer page, so score columns are recognizable even
  // when the scorer name isn't self-explanatory.
  const renderTopCell = (col: { name: string; label: string }) =>
    scorerIds?.includes(col.name) ? (
      <DataList.TopCell key={col.name}>
        <LinkComponent
          href={paths.scorerLink(col.name)}
          className="flex min-w-0 items-center gap-1.5 hover:underline [&>svg]:size-icon-sm [&>svg]:shrink-0"
        >
          <ScorersIcon />
          <span className="min-w-0 truncate">{col.label}</span>
        </LinkComponent>
      </DataList.TopCell>
    ) : (
      <DataList.TopCell key={col.name}>{col.label}</DataList.TopCell>
    );

  return (
    <DataList columns={gridColumns} className="min-w-0" scrollRef={containerRef}>
      <DataList.Top hasLeadingCell={hasSelection}>
        {hasSelection &&
          (onToggleSelectAll ? (
            <DataList.TopSelectCell
              checked={isAllSelected ? true : selectedVisibleCount > 0 ? 'indeterminate' : false}
              onToggle={onToggleSelectAll}
              aria-label="Select all"
            />
          ) : (
            <DataList.TopCell>&nbsp;</DataList.TopCell>
          ))}
        {hasSelection ? (
          <DataList.TopCells colStart={2}>{columns.map(renderTopCell)}</DataList.TopCells>
        ) : (
          columns.map(renderTopCell)
        )}
      </DataList.Top>

      {results.length === 0 ? (
        <DataList.NoMatch message={emptyMessage} />
      ) : (
        <>
          {results.map((result, index) => {
            const hasError = Boolean(result.error);
            const isFeatured = result.id === featuredResultId;

            const rowCells = (
              <>
                {hasItemIdColumn && (
                  <DataList.Cell className="text-muted-foreground">{result.itemId?.slice(0, 8) ?? ''}</DataList.Cell>
                )}

                {hasStatusColumn && (
                  <DataList.Cell className="flex items-center" data-testid={`result-status-${result.id}`}>
                    {result.status ? (
                      <ReviewStatusBadge status={result.status} />
                    ) : (
                      <span className="text-subtle-foreground">—</span>
                    )}
                  </DataList.Cell>
                )}

                {hasInputColumn && (
                  <DataList.TextCell font="mono">{truncate(formatValue(result.input), 200)}</DataList.TextCell>
                )}

                {hasOutputColumn && (
                  <DataList.Cell className="truncate font-mono" data-testid={`result-output-${result.id}`}>
                    {getResultOutputPreview(result) ?? ''}
                  </DataList.Cell>
                )}

                {hasErrorColumn && (
                  <DataList.Cell
                    className="truncate text-destructive-foreground"
                    data-testid={`result-error-${result.id}`}
                  >
                    {getResultErrorMessage(result) ?? ''}
                  </DataList.Cell>
                )}

                {hasTagsColumn && (
                  <DataList.Cell
                    className="flex items-center gap-1 overflow-hidden"
                    data-testid={`result-tags-${result.id}`}
                  >
                    {result.tags?.map(tag => (
                      <ComputedTag key={tag} value={tag} className="shrink-0" />
                    ))}
                  </DataList.Cell>
                )}

                {hasScoresColumn && (
                  <DataList.Cell>
                    <ScoresSummary scores={result.scores} />
                  </DataList.Cell>
                )}

                {hasUsagePair && usage(result)}

                {hasDurationColumn && (
                  <DataList.Cell
                    className="text-muted-foreground tabular-nums"
                    data-testid={`result-duration-${result.id}`}
                  >
                    {formatDuration(runDurationMs(result)) ?? '-'}
                  </DataList.Cell>
                )}

                {scorerIds?.map(scorerId => {
                  const scores = scoresByItemId?.[result.itemId];
                  const score = scores?.find(s => s.scorerId === scorerId);
                  const reason = score?.reason?.trim();
                  return (
                    <DataList.Cell
                      key={scorerId}
                      className="flex items-center gap-1.5 text-muted-foreground tabular-nums"
                    >
                      {score != null ? score.score.toFixed(3) : '-'}
                      {reason && <ScoreReasonHoverCard scorerId={scorerId} reason={reason} nested />}
                    </DataList.Cell>
                  );
                })}
              </>
            );

            if (!selectedIds || !onToggleSelect) {
              return (
                <DataList.RowButton
                  key={result.id}
                  featured={isFeatured}
                  variant={hasError ? 'error' : 'default'}
                  data-selected={isFeatured || undefined}
                  onClick={() => onResultClick(result.id)}
                  {...getRowProps(index)}
                >
                  {rowCells}
                </DataList.RowButton>
              );
            }

            return (
              <DataList.RowWrapper key={result.id}>
                <DataList.SelectCell
                  checked={selectedIds.has(result.id)}
                  onToggle={() => onToggleSelect(result.id)}
                  aria-label={`Select result ${result.itemId}`}
                />
                <DataList.RowButton
                  colStart={2}
                  featured={isFeatured}
                  variant={hasError ? 'error' : 'default'}
                  data-selected={isFeatured || undefined}
                  onClick={() => onResultClick(result.id)}
                  {...getRowProps(index)}
                >
                  {rowCells}
                </DataList.RowButton>
              </DataList.RowWrapper>
            );
          })}

          {children}
        </>
      )}
    </DataList>
  );
}

function ScoresSummary({ scores }: { scores: ExperimentResultsListItem['scores'] }) {
  const values = Array.isArray(scores)
    ? scores.map(s => s.score).filter((v): v is number => v != null)
    : Object.values(scores ?? {});
  const [first] = values;
  if (first === undefined) {
    return (
      <Txt variant="meta" tone="faint">
        —
      </Txt>
    );
  }
  return (
    <div className="flex items-center gap-1">
      <Icon size="xs" className="text-muted-foreground">
        <IconGauge />
      </Icon>
      <Txt variant="meta" tone="muted" font="mono">
        {first.toFixed(2)}
      </Txt>
      {values.length > 1 && <Badge>+{values.length - 1}</Badge>}
    </div>
  );
}

function runDurationMs({ startedAt, completedAt }: ExperimentResultsListItem): number | undefined {
  if (!startedAt || !completedAt) return undefined;
  return new Date(completedAt).getTime() - new Date(startedAt).getTime();
}

/** Format unknown value for display */
function formatValue(value: unknown): string {
  if (value === null || value === undefined) return '-';
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2);
}

/** Truncate string to max length */
function truncate(str: string, max: number): string {
  if (str.length <= max) return str;
  return str.slice(0, max - 1) + '...';
}
