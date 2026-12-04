import type { ClientScoreRowData, ListScoresResponse } from '@mastra/client-js';
import { Fragment } from 'react';
import { TraceScoresListViewEmpty } from './trace-scores-list-view-empty';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/ds/components/HoverCard';
import { MarkdownRenderer } from '@/ds/components/MarkdownRenderer';
import { TablePagination } from '@/ds/components/Table/table-pagination';
import { Txt } from '@/ds/components/Txt';
import { IconCircleInfo } from '@/ds/icons/central/IconCircleInfo';
import { ScorersIcon } from '@/ds/icons/ScorersIcon';

export type TraceScoresListViewProps = {
  /** A page of the anchor span's scores, as `listScoresBySpan` returns it. */
  scores: ListScoresResponse;
  onScoreSelect: (scoreId: string) => void;
  /** Asks the host for another page of `scores`. */
  onPageChange: (page: number) => void;
};

export function TraceScoresListViewRoot({ scores, onScoreSelect, onPageChange }: TraceScoresListViewProps) {
  const { pagination } = scores;
  const isEmpty = scores.scores.length === 0;
  // An empty later page keeps its pager, so there is a way back.
  if (isEmpty && !pagination.page) return <TraceScoresListViewEmpty />;

  const pageCount = pagination.perPage ? Math.ceil(pagination.total / pagination.perPage) : 1;

  return (
    <div className="grid gap-2">
      {isEmpty && <TraceScoresListViewEmpty />}
      <dl className="grid auto-rows-[minmax(1.5rem,auto)] grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1">
        {scores.scores.map(score => (
          <TraceScoreLine key={score.id} score={score} onSelect={() => onScoreSelect(score.id)} />
        ))}
      </dl>
      {(pageCount > 1 || (pagination.page ?? 0) > 0) && (
        <TablePagination
          aria-label="Score pages"
          numbers={false}
          page={pagination.page ?? 0}
          pageCount={pageCount}
          onPageChange={onPageChange}
        />
      )}
    </div>
  );
}

function TraceScoreLine({ score, onSelect }: { score: ClientScoreRowData; onSelect: () => void }) {
  const scorerName = String(score.scorer?.name || score.scorerId || 'Scorer');
  const reason = score.reason?.trim();

  return (
    <Fragment>
      <dt className="flex min-w-0 items-center gap-1.5 text-body-sm text-muted-foreground [&>svg]:size-icon-sm [&>svg]:shrink-0">
        <ScorersIcon />
        <button
          type="button"
          onClick={onSelect}
          aria-label={`Open ${scorerName} score`}
          className="min-w-0 cursor-pointer truncate text-left hover:text-foreground hover:underline"
        >
          {scorerName}
        </button>
      </dt>
      <dd className="flex min-w-0 items-center justify-end gap-1.5 text-right text-body-sm text-foreground tabular-nums">
        {formatScore(score.score)}
        {reason && (
          <HoverCard>
            <HoverCardTrigger
              delay={0}
              closeDelay={100}
              render={
                <button
                  type="button"
                  aria-label={`Show ${scorerName} reason`}
                  className="cursor-pointer text-muted-foreground hover:text-foreground [&>svg]:size-icon-sm"
                />
              }
            >
              <IconCircleInfo />
            </HoverCardTrigger>
            <HoverCardContent side="left" align="start" className="max-h-80 max-w-100 overflow-y-auto">
              <MarkdownRenderer>{reason}</MarkdownRenderer>
            </HoverCardContent>
          </HoverCard>
        )}
      </dd>
    </Fragment>
  );
}

const formatScore = (value: number | null | undefined) => (value != null ? value.toFixed(2) : '-');
