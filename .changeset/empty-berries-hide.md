---
'@mastra/playground-ui': minor
---

**Breaking:** `TracesExplorer.Panel` takes the open trace's span view as a required `spans` prop, so each host says what the main column draws. Pass the new `TracesExplorer.Spans` for the standard tree and timeline (highlighted spans, time to first chunk and token, signal labels), or your own view, for example one that loads a large trace's spans page by page.

```tsx
// Before
<TracesExplorer.Panel trace={trace} />

// After
<TracesExplorer.Panel trace={trace} spans={<TracesExplorer.Spans traceSpans={trace?.fullTrace?.spans} />} />
```

`TraceSpanPanelView` takes the spans as a required `spansSlot` and no longer accepts `featuredSpanIds` or `rootStreamingTimings`. Pass them to a `TracePanel.Spans` in that slot, where the timings prop is named `streamingTimings`, and pass the full trace's spans as `traceSpans` so signal labels still show. `TraceSpanPanel` is unchanged.

```tsx
// Before
<TraceSpanPanelView {...props} fullTrace={fullTrace} featuredSpanIds={featuredSpanIds} rootStreamingTimings={timings} />

// After
<TraceSpanPanelView
  {...props}
  fullTrace={fullTrace}
  spansSlot={
    <TracePanel.Spans featuredSpanIds={featuredSpanIds} streamingTimings={timings} traceSpans={fullTrace?.spans} />
  }
/>
```
