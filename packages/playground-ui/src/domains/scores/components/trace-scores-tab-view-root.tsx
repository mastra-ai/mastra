import type { ClientScoreRowData, ListScoresResponse } from '@mastra/client-js';
import { useState } from 'react';
import { TraceScoresTabViewEmpty } from './trace-scores-tab-view-empty';
import { Card, CardContent } from '@/ds/components/Card';
import { Metadata } from '@/ds/components/Metadata';
import { TablePagination } from '@/ds/components/Table/table-pagination';
import { getShortId } from '@/ds/components/Text';
import { Txt } from '@/ds/components/Txt';
import { controlStateColorTransition } from '@/ds/primitives/transitions';
import { quietTextHover } from '@/ds/primitives/typography';
import { cn } from '@/utils/cn';
import { formatDate } from '@/utils/date-format';

const REASON_PREVIEW_LENGTH = 100;

export type TraceScoresTabViewProps = {
  /** A page of the anchor span's scores, as `listScoresBySpan` returns it. */
  scores: ListScoresResponse;
  onScoreSelect: (scoreId: string) => void;
  /** Asks the host for another page of `scores`. */
  onPageChange: (page: number) => void;
};

export function TraceScoresTabViewRoot({ scores, onScoreSelect, onPageChange }: TraceScoresTabViewProps) {
  const isEmpty = scores.scores.length === 0;
  // An empty later page keeps its pager, so there is a way back.
  if (isEmpty && !scores.pagination?.page) return <TraceScoresTabViewEmpty />;

  return (
    <div className="grid content-start gap-3">
      {isEmpty && <TraceScoresTabViewEmpty />}
      {scores.scores.map(score => (
        <TraceScoreCard key={score.id} score={score} onSelect={() => onScoreSelect(score.id)} />
      ))}
      <TraceScoresPagination pagination={scores.pagination} onPageChange={onPageChange} />
    </div>
  );
}

function TraceScoreCard({ score, onSelect }: { score: ClientScoreRowData; onSelect: () => void }) {
  const createdAt = new Date(score.createdAt);
  const scorerName = String(score.scorer?.name || score.scorer?.id || 'Scorer');

  return (
    // The button's ::after covers the card, so the whole card opens the score; Read more sits above it.
    <Card className="relative min-w-0">
      <CardContent>
        <div className="grid gap-1.5">
          <button
            type="button"
            onClick={onSelect}
            aria-label={`Score ${getShortId(score.id)}`}
            className="grid cursor-pointer gap-1 text-left after:absolute after:inset-0 after:content-['']"
          >
            <Txt as="span" variant="subheading" tone="ink">
              {scorerName}
            </Txt>
            <strong className="text-title text-foreground tabular-nums [text-box:trim-both_cap_alphabetic]">
              {String(score.score)}
            </strong>
            <Txt as="span" variant="meta" tone="muted" numeric>
              <Metadata>
                <Metadata.Item>
                  <Txt as="span" variant="meta" font="mono">
                    {getShortId(score.id)}
                  </Txt>
                </Metadata.Item>
                <Metadata.Item>{formatDate(createdAt, 'date-time-seconds')}</Metadata.Item>
              </Metadata>
            </Txt>
          </button>
          {score.reason && <TraceScoreReason reason={score.reason} />}
        </div>
      </CardContent>
    </Card>
  );
}

function TraceScoreReason({ reason }: { reason: string }) {
  const [expanded, setExpanded] = useState(false);
  const isLong = reason.length > REASON_PREVIEW_LENGTH;
  const text = isLong && !expanded ? `${reason.slice(0, REASON_PREVIEW_LENGTH).trimEnd()}…` : reason;

  return (
    <Txt variant="caption" tone="faint">
      {text}
      {isLong && (
        <>
          {' '}
          <button
            type="button"
            onClick={() => setExpanded(value => !value)}
            className={cn(quietTextHover, controlStateColorTransition, 'relative z-10 underline underline-offset-2')}
          >
            <Txt as="span" variant="caption">
              {expanded ? 'Read less' : 'Read more'}
            </Txt>
          </button>
        </>
      )}
    </Txt>
  );
}

function TraceScoresPagination({
  pagination,
  onPageChange,
}: {
  pagination?: ListScoresResponse['pagination'];
  onPageChange: (page: number) => void;
}) {
  const pageCount = pagination?.perPage ? Math.ceil(pagination.total / pagination.perPage) : 1;
  if (!pagination) return null;

  return (
    <TablePagination
      aria-label="Score pages"
      numbers={false}
      page={pagination.page}
      pageCount={pageCount}
      onPageChange={onPageChange}
    />
  );
}
