import type { ThreadTraceSelectedSpan } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { TraceThreadPanelView } from '@mastra/playground-ui/domains/traces/components/trace-thread-panel-view';
import { useState } from 'react';
import { ThreadTurns } from './thread-turns';

/**
 * The open thread, in a drawer next to the thread list: its turns as traces, latest page first, loaded
 * through the built-in MCP server's tools. The thread parts never fetch; this app loads what they draw.
 */
export function ThreadDrawer({ threadId, onClose }: { threadId: string | undefined; onClose: () => void }) {
  // The open span, with the thread it was opened in: another thread shows none, so the drawer's width and
  // its span detail both follow the thread on screen.
  const [openSpan, setOpenSpan] = useState<{ threadId: string; span: ThreadTraceSelectedSpan }>();
  const selectedSpan = openSpan && openSpan.threadId === threadId ? openSpan.span : null;

  return (
    <TraceThreadPanelView
      open={!!threadId}
      threadId={threadId ?? ''}
      depth={1}
      closeLabel="Close"
      // The drawer takes the full frame while a span detail is open.
      hasSelectedSpan={!!selectedSpan}
      onClose={onClose}
    >
      {threadId && (
        <ThreadTurns
          // Each thread pages its own turns.
          key={threadId}
          threadId={threadId}
          selectedSpan={selectedSpan}
          onSelectedSpanChange={span => setOpenSpan(span ? { threadId, span } : undefined)}
        />
      )}
    </TraceThreadPanelView>
  );
}
