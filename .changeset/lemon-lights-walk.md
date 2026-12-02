---
'@mastra/playground-ui': minor
---

Removed trace components that Studio and Platform no longer render, and the unused `ee/topics` entry.

**Removed**

- `TraceTimeline`, `TraceTimelineSpan`, `TimelineStructureSign` and `TimelineTimingCol`: use `TraceSpanTimeline` and `TraceSpanTree`, or compose `TracePanel`.
- `SpanDetailsView`, `TraceDetailsView`, `TraceIdButton`, `SpanSummaryDescription` and `SpanRunId`: use `SpanDataPanelView` and `TracePanel`.
- `SpanPayloadSection`, `SpanPayloadJsonSection`, `SpanErrorRenderer`, `SpanProcessorAttributes`, `SpanProcessorMutations`, `SpanToolsSection`, `SpanToolCallsSection` and `SpanAvailableToolsSection`: `SpanDataPanelView` draws these. `SpanErrorDetails`, `SpanToolList` and `SpanToolCallList` stay.
- `TracesListModeToggle`: use `TracesSpansSwitch`.
- `@mastra/playground-ui/ee/topics`: `TopicsLayout`, `TopicTraceDetailsPanel`, `TopicTraceSummaryList`, and their types and helpers. There is no replacement; Trace Intelligence lives in `@mastra/playground-ui/ee/signals`.

**Migrating**

`TraceSpanTimeline` takes the same props as `TraceTimeline`, except `chartWidth`, which is gone. `SpanDataPanelView` replaces `SpanDetailsView`: pass `traceId` as well, and `onClose` becomes optional.

Before:

```tsx
import { TraceTimeline } from '@mastra/playground-ui/domains/traces/components/trace-timeline';
import { SpanDetailsView } from '@mastra/playground-ui/domains/traces/components/span-details-view';

<>
  <TraceTimeline hierarchicalSpans={spans} onSpanClick={setSpanId} selectedSpanId={spanId} />
  <SpanDetailsView spanId={spanId} span={span} onClose={close} />
</>
```

After:

```tsx
import { TraceSpanTimeline } from '@mastra/playground-ui/domains/traces/components/trace-span-timeline';
import { SpanDataPanelView } from '@mastra/playground-ui/domains/traces/components/span-data-panel-view';

<>
  <TraceSpanTimeline hierarchicalSpans={spans} onSpanClick={setSpanId} selectedSpanId={spanId} />
  <SpanDataPanelView traceId={traceId} spanId={spanId} span={span} onClose={close} />
</>
```
