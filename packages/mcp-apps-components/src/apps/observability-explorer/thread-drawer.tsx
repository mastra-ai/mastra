import { TraceThreadPanelView } from '@mastra/playground-ui/domains/traces/components/trace-thread-panel-view';
import { useState } from 'react';
import { ThreadTurns } from './thread-turns';

/**
 * The open thread, in a drawer next to the thread list: its turns as traces, latest page first, loaded
 * through the built-in MCP server's tools. The thread parts never fetch; this app loads what they draw.
 */
export function ThreadDrawer({ threadId, onClose }: { threadId: string | undefined; onClose: () => void }) {
  // The drawer takes the full frame while a span detail is open.
  const [hasSelectedSpan, setHasSelectedSpan] = useState(false);

  return (
    <TraceThreadPanelView
      open={!!threadId}
      threadId={threadId ?? ''}
      depth={1}
      closeLabel="Close"
      hasSelectedSpan={hasSelectedSpan}
      onClose={onClose}
    >
      {threadId && (
        <ThreadTurns
          // A span opened in one thread means nothing in the next one.
          key={threadId}
          threadId={threadId}
          onSelectedSpanChange={selected => setHasSelectedSpan(!!selected)}
        />
      )}
    </TraceThreadPanelView>
  );
}
