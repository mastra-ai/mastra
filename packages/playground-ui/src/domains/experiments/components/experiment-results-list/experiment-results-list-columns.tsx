import type { ClientScoreRowData } from '@mastra/client-js';
import type { ReactNode } from 'react';
import { formatPayload } from '../../utils/format-payload';
import { getResultErrorMessage, getResultOutputPreview } from '../../utils/result-output';
import { ScoreReasonHoverCard } from '../comparison/score-reason-hover-card';
import type { ExperimentResultsListColumn, ExperimentResultsListItem } from './experiment-results-list-types';
import { ScorerHeader } from './scorer-header';
import { ScoresSummary } from './scores-summary';
import { ComputedTag } from '@/domains/observability';
import { ReviewStatusBadge } from '@/domains/review/components/review-status-badge';
import { DataList } from '@/ds/components/DataList';
import { formatDuration } from '@/utils/duration';

const truncate = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}...`);

function runDurationMs({ startedAt, completedAt }: ExperimentResultsListItem): number | undefined {
  if (!startedAt || !completedAt) return undefined;
  return new Date(completedAt).getTime() - new Date(startedAt).getTime();
}

const header = (label: string) => <DataList.TopCell>{label}</DataList.TopCell>;

/** The dataset item's short id. */
export const itemIdColumn = (width = '7rem'): ExperimentResultsListColumn => ({
  key: 'itemId',
  width,
  header: header('Item ID'),
  cell: result => <DataList.Cell className="text-muted-foreground">{result.itemId.slice(0, 8)}</DataList.Cell>,
});

/** The result's review status. */
export const statusColumn = (): ExperimentResultsListColumn => ({
  key: 'status',
  width: 'auto',
  header: header('Status'),
  cell: result => (
    <DataList.Cell className="flex items-center" data-testid={`result-status-${result.id}`}>
      {result.status ? <ReviewStatusBadge status={result.status} /> : <span className="text-subtle-foreground">—</span>}
    </DataList.Cell>
  ),
});

/** What the run was given, on one line. */
export const inputColumn = (): ExperimentResultsListColumn => ({
  key: 'input',
  width: '20rem',
  header: header('Input'),
  cell: result => <DataList.TextCell font="mono">{truncate(formatPayload(result.input), 200)}</DataList.TextCell>,
});

/** The run's output as plain text (an agent's final text, never rendered as markdown). */
export const outputColumn = (): ExperimentResultsListColumn => ({
  key: 'output',
  width: '20rem',
  header: header('Output'),
  cell: result => (
    <DataList.Cell className="truncate font-mono" data-testid={`result-output-${result.id}`}>
      {getResultOutputPreview(result) ?? ''}
    </DataList.Cell>
  ),
});

/** Why the run failed. */
export const errorColumn = (): ExperimentResultsListColumn => ({
  key: 'error',
  width: '20rem',
  header: header('Error'),
  cell: result => (
    <DataList.Cell className="truncate text-destructive-foreground" data-testid={`result-error-${result.id}`}>
      {getResultErrorMessage(result) ?? ''}
    </DataList.Cell>
  ),
});

/** The Output column when any result has output to preview, the Error column when any failed. */
export function outputAndErrorColumns(results: ExperimentResultsListItem[]): ExperimentResultsListColumn[] {
  return [
    ...(results.some(result => getResultOutputPreview(result)) ? [outputColumn()] : []),
    ...(results.some(result => getResultErrorMessage(result)) ? [errorColumn()] : []),
  ];
}

/** The result's tags. */
export const tagsColumn = (): ExperimentResultsListColumn => ({
  key: 'tags',
  width: 'auto',
  header: header('Tags'),
  cell: result => (
    <DataList.Cell className="flex items-center gap-1 overflow-hidden" data-testid={`result-tags-${result.id}`}>
      {result.tags?.map(tag => (
        <ComputedTag key={tag} value={tag} className="shrink-0" />
      ))}
    </DataList.Cell>
  ),
});

/** The result's first inline score, with how many more it has. */
export const scoresColumn = (width = '6rem'): ExperimentResultsListColumn => ({
  key: 'scores',
  width,
  header: header('Scores'),
  cell: result => (
    <DataList.Cell>
      <ScoresSummary scores={result.scores} />
    </DataList.Cell>
  ),
});

/** How long the run took. */
export const durationColumn = (): ExperimentResultsListColumn => ({
  key: 'duration',
  width: 'auto',
  header: header('Duration'),
  cell: result => (
    <DataList.Cell className="text-muted-foreground tabular-nums" data-testid={`result-duration-${result.id}`}>
      {formatDuration(runDurationMs(result)) ?? '-'}
    </DataList.Cell>
  ),
});

/** The Cost column: `cell` draws `ExperimentResultsList.CostCell`, or `UsageCellSkeleton` while the host loads usage. */
export const costColumn = (cell: (result: ExperimentResultsListItem) => ReactNode): ExperimentResultsListColumn => ({
  key: 'cost',
  width: 'auto',
  header: header('Cost'),
  cell,
});

/** The Tokens column: `cell` draws `ExperimentResultsList.TokensCell`, or `UsageCellSkeleton` while the host loads usage. */
export const tokensColumn = (cell: (result: ExperimentResultsListItem) => ReactNode): ExperimentResultsListColumn => ({
  key: 'tokens',
  width: 'auto',
  header: header('Tokens'),
  cell,
});

type ScoresByItemId = Record<string, Array<Pick<ClientScoreRowData, 'scorerId' | 'score' | 'reason'>>>;

/** One column per scorer of the scores, sorted, each with the item's score and the scorer's reason. */
export function scorerColumns(scoresByItemId: ScoresByItemId): ExperimentResultsListColumn[] {
  const scorerIds = [
    ...new Set(Object.values(scoresByItemId).flatMap(scores => scores.map(s => s.scorerId))),
  ].toSorted();
  return scorerIds.map(scorerId => ({
    key: `scorer:${scorerId}`,
    width: 'auto',
    header: <ScorerHeader scorerId={scorerId} />,
    cell: result => {
      const score = scoresByItemId[result.itemId]?.find(s => s.scorerId === scorerId);
      const reason = score?.reason?.trim();
      return (
        <DataList.Cell className="flex items-center gap-1.5 text-muted-foreground tabular-nums">
          {score != null ? score.score.toFixed(3) : '-'}
          {reason && <ScoreReasonHoverCard scorerId={scorerId} reason={reason} nested />}
        </DataList.Cell>
      );
    },
  }));
}
