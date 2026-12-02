'use client';

import type { ClientScoreRowData, DatasetExperimentResult } from '@mastra/client-js';
import { useMemo, useCallback } from 'react';
import type { ReactNode } from 'react';
import { useExperimentItemPanel } from '../context/experiment-item-panel-context';
import { getOptionalResultColumns } from '../utils/result-output';
import { ExperimentResultsList } from './experiment-results-list';

export type ExperimentResultsSectionProps = {
  results: DatasetExperimentResult[];
  selectedIds: Set<string>;
  onToggleSelect: (resultId: string) => void;
  onToggleSelectAll: () => void;
  /** Shows the Cost and Tokens columns. */
  supportsMetrics?: boolean;
  /** Scores grouped by item id; adds one column per scorer found. */
  scoresByItemId?: Record<string, Array<Pick<ClientScoreRowData, 'scorerId' | 'score' | 'reason'>>>;
  /**
   * The Cost and Tokens cells of a row when `supportsMetrics`: `ExperimentResultsList.Usage` once the host has the
   * results' usage, `ExperimentResultsList.UsageSkeleton` while it loads it.
   */
  usage?: (result: DatasetExperimentResult) => ReactNode;
  /** Under the rows: `ExperimentResultsList.NextPage` while the host has another page, `.LoadingMore` while it loads it. */
  children?: ReactNode;
};

/**
 * Results section of an experiment, inside an `ExperimentItemPanelProvider`. Clicking a row opens
 * (or closes) that item's panel and the open item's row is highlighted. Selection is owned by the
 * page so the bulk actions can render in the top area next to the page actions.
 */
export function ExperimentResultsSection({
  results,
  selectedIds,
  onToggleSelect,
  onToggleSelectAll,
  supportsMetrics = false,
  scoresByItemId,
  usage,
  children,
}: ExperimentResultsSectionProps) {
  const { currentItemId, openItem, close } = useExperimentItemPanel();

  const featuredResultId = useMemo(
    () => (currentItemId ? (results.find(r => r.itemId === currentItemId)?.id ?? null) : null),
    [results, currentItemId],
  );

  const scorerIds = useMemo(() => {
    if (!scoresByItemId) return [];
    const ids = new Set<string>();
    for (const scores of Object.values(scoresByItemId)) {
      for (const score of scores) {
        ids.add(score.scorerId);
      }
    }
    return [...ids].sort();
  }, [scoresByItemId]);

  const handleResultClick = useCallback(
    (resultId: string) => {
      const result = results.find(r => r.id === resultId);
      if (!result) return;
      if (result.itemId === currentItemId) {
        close();
      } else {
        openItem(result.itemId);
      }
    },
    [results, currentItemId, close, openItem],
  );

  const resultsListColumns = useMemo(
    () => [
      { name: 'itemId', label: 'Item ID', size: '7rem' },
      { name: 'input', label: 'Input', size: '20rem' },
      ...getOptionalResultColumns(results),
      ...(supportsMetrics
        ? [
            { name: 'cost', label: 'Cost', size: 'auto' },
            { name: 'tokens', label: 'Tokens', size: 'auto' },
          ]
        : []),
      { name: 'duration', label: 'Duration', size: 'auto' },
      ...scorerIds.map(id => ({ name: id, label: id, size: 'auto' })),
    ],
    [results, scorerIds, supportsMetrics],
  );

  return (
    <div className="h-full min-h-0 min-w-0 overflow-y-auto">
      <ExperimentResultsList
        results={results}
        featuredResultId={featuredResultId}
        onResultClick={handleResultClick}
        columns={resultsListColumns}
        scoresByItemId={scoresByItemId}
        scorerIds={scorerIds}
        usage={usage}
        selectedIds={selectedIds}
        onToggleSelect={onToggleSelect}
        onToggleSelectAll={onToggleSelectAll}
      >
        {children}
      </ExperimentResultsList>
    </div>
  );
}

// Item ID, Input, (Cost, Tokens,) Duration: the columns every run shows.
const SKELETON_COLUMNS = ['7rem', '20rem', 'auto'];
const SKELETON_COLUMNS_WITH_USAGE = ['7rem', '20rem', 'auto', 'auto', 'auto'];

/** The results' place while the host loads their first page. */
export function ExperimentResultsSectionSkeleton({ supportsMetrics = false }: { supportsMetrics?: boolean }) {
  return (
    <div className="h-full min-h-0 min-w-0 overflow-y-auto">
      <ExperimentResultsList.Skeleton
        selectable
        columnSizes={supportsMetrics ? SKELETON_COLUMNS_WITH_USAGE : SKELETON_COLUMNS}
      />
    </div>
  );
}
