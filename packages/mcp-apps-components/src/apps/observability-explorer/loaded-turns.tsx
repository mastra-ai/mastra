import { ThreadTrace } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import type { ReactNode } from 'react';
import { ThreadSpanDetail } from './thread-span-detail';
import type { ThreadTurnsProps } from './thread-turns';
import { TurnMessages } from './turn-messages';
import { TurnSpans } from './turn-spans';

export type LoadedTurnsProps = Pick<ThreadTurnsProps, 'selectedSpan' | 'onSelectedSpanChange'> & {
  traceIds: string[];
  onLoadOlder: () => void;
  /** Above the turns: `ThreadTrace.OlderTurnsError` when the last older page failed. */
  olderTurns?: ReactNode;
};

/** The thread's turns: each turn's slots and the open span's detail load what they draw. */
export function LoadedTurns({
  traceIds,
  onLoadOlder,
  olderTurns,
  selectedSpan,
  onSelectedSpanChange,
}: LoadedTurnsProps) {
  return (
    <ThreadTrace
      traceIds={traceIds}
      selectedSpan={selectedSpan}
      onSelectedSpanChange={onSelectedSpanChange}
      onLoadOlder={onLoadOlder}
      spanDetail={<ThreadSpanDetail />}
    >
      {olderTurns}
      {traceIds.map((traceId, index) => (
        <ThreadTrace.Row
          key={traceId}
          traceId={traceId}
          label={`Turn ${index + 1}`}
          messages={<TurnMessages traceId={traceId} />}
          spans={<TurnSpans traceId={traceId} />}
        />
      ))}
    </ThreadTrace>
  );
}
