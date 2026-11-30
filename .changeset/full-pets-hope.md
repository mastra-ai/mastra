---
'@mastra/playground-ui': minor
---

`TracePanel` no longer drops the open span on its own. When you pass `selectedSpanId`, the panel follows it and reports clicks through `onSpanSelect`, even when `spans` does not hold that span: a link to a span that is not loaded yet (for example one on a later page) stays open, and the span detail shows "Span not found." when the span does not exist. It no longer calls `onSpanSelect(undefined)` to clear a span it cannot find. Without `selectedSpanId`, the panel keeps its own selection as before.

```tsx
const [spanId, setSpanId] = useState<string | null>(null);

<TracePanel traceId={traceId} spans={spans} selectedSpanId={spanId} onSpanSelect={id => setSpanId(id ?? null)} onClose={close}>
  …
</TracePanel>
```

`TracePanel.Main` now only lays out its toolbar, notices and spans. `TracePanel.Spans` shows "No spans found for this trace." itself, so a span view of your own in the `spans` slot always mounts and draws its own loading and empty states. The span search stays above an empty trace.
