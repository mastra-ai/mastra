import { TraceScoresTab } from '@mastra/playground-ui/domains/scores/components/trace-scores-tab';
import { ThreadTrace } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { getTraceRootSpan } from '@mastra/playground-ui/domains/traces/components/trace-thread-context';
import { useThreadTraceSpans } from '@mastra/playground-ui/domains/traces/hooks/use-thread-trace-spans';
import { useFeedbackAvailable } from '@mastra/react/hooks/capabilities';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { ThreadSpanDetail } from './thread-span-detail';
import type { ThreadTurnsProps } from './thread-turns';
import { TurnFeedback } from './turn-feedback';
import { TurnMessages } from './turn-messages';
import { TurnSpans } from './turn-spans';

export type LoadedTurnsProps = Pick<ThreadTurnsProps, 'selectedSpan' | 'onSelectedSpanChange'> & {
  traceIds: string[];
  onLoadOlder: () => void;
  /** Above the turns: `ThreadTrace.OlderTurnsError` when the last older page failed. */
  olderTurns?: ReactNode;
};

/** Scores open in Studio, which this app can't route to. */
const ignoreScore = () => {};

/** The thread's turns: each turn's slots and the open span's detail load what they draw. */
export function LoadedTurns({
  traceIds,
  onLoadOlder,
  olderTurns,
  selectedSpan,
  onSelectedSpanChange,
}: LoadedTurnsProps) {
  const turns = useThreadTraceSpans(traceIds);
  // The first page is shown only once its turns' spans have settled too, so the rows mount complete
  // instead of each one loading on its own. Older pages are prepended later and keep their per-row loading.
  const [firstPage] = useState(() => new Set(traceIds));
  const isReady = turns.every(turn => !firstPage.has(turn.traceId) || !turn.isLoading);
  const withFeedback = useFeedbackAvailable().enabled;

  if (!isReady) return <ThreadTrace.Skeleton withFeedback={withFeedback} />;

  return (
    <ThreadTrace
      traceIds={traceIds}
      selectedSpan={selectedSpan}
      onSelectedSpanChange={onSelectedSpanChange}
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
            messages={<TurnMessages traceId={turn.traceId} />}
            feedback={withFeedback && <TurnFeedback key={turn.traceId} traceId={turn.traceId} />}
            scores={
              rootSpanId && (
                <TraceScoresTab
                  key={turn.traceId}
                  traceId={turn.traceId}
                  spanId={rootSpanId}
                  onScoreSelect={ignoreScore}
                />
              )
            }
            spans={<TurnSpans traceId={turn.traceId} />}
          />
        );
      })}
    </ThreadTrace>
  );
}
