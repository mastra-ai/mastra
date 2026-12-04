---
'@mastra/playground-ui': minor
---

The observability components no longer reach for the Mastra client on their own: your app passes the parts that need it.

**Tool calls in traces**

`TracePanel.Messages`, `ThreadTrace.TurnMessages` and `SpanDataPanel.Output` now require `renderToolCall`. They no longer fall back to `RecordedToolCard`, whose badges load a call's background task and MCP task. Pass `RecordedToolCard` to draw the calls from what the trace recorded, or your own cards.

```tsx
// Before
<SpanDataPanel.Output traceSpans={spans} />;

// After
import { RecordedToolCard } from '@mastra/playground-ui/domains/chat/tools/recorded-tool-card';
import type { ToolCardProps } from '@mastra/playground-ui/domains/chat/tools/tool-card';

const renderToolCall = (call: ToolCardProps) => <RecordedToolCard {...call} />;

<SpanDataPanel.Output traceSpans={spans} renderToolCall={renderToolCall} />;
```

**Expired sessions**

The error parts of the traces, spans, threads, logs, metrics and dashboards components no longer render `SessionExpired` themselves. Pass it as `sessionExpired`, as the datasets and experiments error parts already take it. Without it, an expired session reads as any other failure.

This applies to `TracesErrorContent`, `LogsErrorContent`, `ChartCardError`, `DistinctIdsCardError`, `TracesExplorer.ListError`, `SpansExplorer.ListError`, `ThreadsExplorer.ListError`, `TracePanel.MessagesError`, `TracePanel.SpansError`, `ThreadTrace.TurnMessagesError`, `ThreadTrace.Error`, `SpanDataPanelError` and `StatelessWidget`.

```tsx
// Before
if (error) return <SpanDataPanelError error={error} />;

// After
import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';

if (error) return <SpanDataPanelError error={error} sessionExpired={<SessionExpired />} />;
```

**Column preferences**

`useTraceColumnPreferences` takes the `localStorage` key to keep the columns under. Build it with `useTraceColumnPreferencesStorageKey` from `@mastra/react/hooks/traces`, which keeps each server's columns apart, as before.

```tsx
// Before
const columns = useTraceColumnPreferences({ scope: 'spans' });

// After
import { useTraceColumnPreferencesStorageKey } from '@mastra/react/hooks/traces';

const columns = useTraceColumnPreferences({ scope: 'spans', storageKey: useTraceColumnPreferencesStorageKey('spans') });
```
