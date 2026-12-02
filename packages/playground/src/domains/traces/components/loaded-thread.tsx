import { TraceScoresTab } from '@mastra/playground-ui/domains/scores/components/trace-scores-tab';
import { ThreadTrace } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import type { ThreadTraceSelectedSpan } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { getTraceRootSpan } from '@mastra/playground-ui/domains/traces/components/trace-thread-context';
import { useStudioTraceNavigation } from '@mastra/playground-ui/domains/traces/hooks/use-studio-trace-navigation';
import { useThreadTraceSpans } from '@mastra/playground-ui/domains/traces/hooks/use-thread-trace-spans';
import { useTraceSpans } from '@mastra/react/hooks/traces';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { ThreadSpanDetail } from './thread-span-detail';
import { ThreadTurnMessages } from './thread-turn-messages';
import { ThreadTurnSpans } from './thread-turn-spans';
import type { ThreadViewByTraceProps } from './thread-view-by-trace';
import { TraceFeedbackTab } from './trace-feedback-tab';

export interface LoadedThreadProps extends Pick<
  ThreadViewByTraceProps,
  'onSelectedSpanChange' | 'withFeedback' | 'feedbackOptions' | 'onOpenScore'
> {
  /** The thread's turns loaded so far, oldest first. */
  traceIds: string[];
  onLoadOlder: () => void;
  /** Above the turns: `ThreadTrace.OlderTurnsError` when the host's last older page failed. */
  olderTurns?: ReactNode;
}

/** A thread whose list has loaded: loads each turn's spans and the record of the span the reader opens. */
export function LoadedThread({
  traceIds,
  onLoadOlder,
  olderTurns,
  onSelectedSpanChange,
  withFeedback,
  feedbackOptions,
  onOpenScore,
}: LoadedThreadProps) {
  const turns = useThreadTraceSpans(traceIds);
  // The first page is shown only once its turns' spans have settled too, so the rows mount complete
  // instead of each one loading on its own. Older pages are prepended later and keep their per-row loading.
  const [firstPage] = useState(() => new Set(traceIds));
  const isReady = turns.every(turn => !firstPage.has(turn.traceId) || !turn.isLoading);

  const [selectedSpan, setSelectedSpan] = useState<ThreadTraceSelectedSpan | null>(null);
  // The rows read their spans passively; this active observer keeps the selected trace fresh on focus/reconnect.
  useTraceSpans({ traceId: selectedSpan?.traceId, queryOptions: { enabled: !!selectedSpan } });
  // Studio opens each turn's trace, tools and delegated agents through its router.
  const navigation = useStudioTraceNavigation();

  if (!isReady) return <ThreadTrace.Skeleton withFeedback={withFeedback} />;
  if (turns.length === 0) return <ThreadTrace.Empty />;

  return (
    <ThreadTrace
      data-testid="thread-view-by-trace"
      navigation={navigation}
      traceIds={traceIds}
      selectedSpan={selectedSpan}
      onSelectedSpanChange={selected => {
        setSelectedSpan(selected);
        onSelectedSpanChange?.(selected);
      }}
      onLoadOlder={onLoadOlder}
      spanDetail={<ThreadSpanDetail />}
    >
      {olderTurns}
      {turns.map((turn, index) => {
        const rootSpanId = getTraceRootSpan(turn.spans)?.spanId;
        return (
          <ThreadTrace.Row
            key={turn.traceId}
            traceId={turn.traceId}
            label={`Turn ${index + 1}`}
            link={<ThreadTrace.TraceLink />}
            messages={<ThreadTurnMessages traceId={turn.traceId} />}
            feedback={
              withFeedback && (
                <TraceFeedbackTab
                  key={turn.traceId}
                  traceId={turn.traceId}
                  variant="thread"
                  feedbackOptions={feedbackOptions}
                />
              )
            }
            scores={
              rootSpanId && (
                <TraceScoresTab
                  key={turn.traceId}
                  traceId={turn.traceId}
                  spanId={rootSpanId}
                  onScoreSelect={scoreId => onOpenScore(turn.traceId, scoreId)}
                />
              )
            }
            spans={<ThreadTurnSpans traceId={turn.traceId} />}
          />
        );
      })}
    </ThreadTrace>
  );
}
