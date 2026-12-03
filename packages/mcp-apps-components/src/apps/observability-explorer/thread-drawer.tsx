import type { ThreadTraceSelectedSpan } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { TraceThreadPanelView } from '@mastra/playground-ui/domains/traces/components/trace-thread-panel-view';
import { ThreadTurns } from './thread-turns';

export type ThreadDrawerProps = {
  threadId: string | undefined;
  /** The span open beside the turns (`null`: none). The host clears it whenever the open thread changes or closes. */
  selectedSpan: ThreadTraceSelectedSpan | null;
  onSelectedSpanChange: (selected: ThreadTraceSelectedSpan | null) => void;
  onClose: () => void;
};

/**
 * The open thread, in a drawer next to the thread list: its turns as traces, latest page first, loaded
 * through the built-in MCP server's tools. The thread parts never fetch; this app loads what they draw.
 */
export function ThreadDrawer({ threadId, selectedSpan, onSelectedSpanChange, onClose }: ThreadDrawerProps) {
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
          onSelectedSpanChange={onSelectedSpanChange}
        />
      )}
    </TraceThreadPanelView>
  );
}
