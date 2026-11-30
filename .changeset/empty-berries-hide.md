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

`TraceSpanPanelView` takes the spans as a required `spansSlot` (typically a `TracePanel.Spans`) and no longer accepts `featuredSpanIds` or `rootStreamingTimings`: pass them to that `TracePanel.Spans` instead. `TraceSpanPanel` is unchanged.
