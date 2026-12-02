import { ThreadTrace } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import type { ThreadTraceSelectedSpan } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { useState } from 'react';
import { ThreadSpanDetail } from './thread-span-detail';
import type { ThreadTurnsProps } from './thread-turns';
import { TurnMessages } from './turn-messages';
import { TurnSpans } from './turn-spans';

export type LoadedTurnsProps = Pick<ThreadTurnsProps, 'onSelectedSpanChange'> & {
  traceIds: string[];
  onLoadOlder: () => void;
};

/** The thread's turns: each turn's slots and the open span's detail load what they draw. */
export function LoadedTurns({ traceIds, onLoadOlder, onSelectedSpanChange }: LoadedTurnsProps) {
  const [selectedSpan, setSelectedSpan] = useState<ThreadTraceSelectedSpan | null>(null);
  return (
    <ThreadTrace
      traceIds={traceIds}
      selectedSpan={selectedSpan}
      onSelectedSpanChange={selected => {
        setSelectedSpan(selected);
        onSelectedSpanChange(selected);
      }}
      onLoadOlder={onLoadOlder}
      spanDetail={<ThreadSpanDetail />}
    >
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
