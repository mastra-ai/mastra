import type { ThreadTraceSelectedSpan } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { TracesPageSkeleton } from '@mastra/playground-ui/domains/traces/components/traces-page-skeleton';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { useState } from 'react';
import { ThreadDrawer } from './thread-drawer';
import { ThreadsList } from './threads-list';

/** The Threads tab: the thread list, and the open thread in a drawer beside it. */
export function ThreadsTab() {
  const { data: capabilities, isLoading } = useObservabilityCapabilities();
  const [threadId, setThreadId] = useState<string>();
  const [selectedSpan, setSelectedSpan] = useState<ThreadTraceSelectedSpan | null>(null);
  // A span belongs to the thread it was opened in: opening, switching or closing a thread drops it.
  const showThread = (next: string | undefined) => {
    setThreadId(next);
    setSelectedSpan(null);
  };

  if (isLoading) return <TracesPageSkeleton />;
  // The tab shows only for a store that reports thread queries.
  if (!capabilities) return null;
  return (
    <>
      <ThreadsList capabilities={capabilities} selectedThreadId={threadId} onSelectedThreadChange={showThread} />
      <ThreadDrawer
        threadId={threadId}
        selectedSpan={selectedSpan}
        onSelectedSpanChange={setSelectedSpan}
        onClose={() => showThread(undefined)}
      />
    </>
  );
}
