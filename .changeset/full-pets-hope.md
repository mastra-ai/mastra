---
'@mastra/playground-ui': minor
---

**Breaking:** `TracePanel` no longer manages the open span on its own. `selectedSpanId` is fully controlled: the panel reports clicks through `onSpanSelect` and never clears the selection itself, even when `spans` does not hold that span. A link to a span that is not loaded yet (for example one on a later page) stays open, and the span detail shows "Span not found." when the span does not exist. Pass the selection back to the panel:

```tsx
const [spanId, setSpanId] = useState<string>();

<TracePanel traceId={traceId} spans={spans} selectedSpanId={spanId} onSpanSelect={setSpanId} onClose={close}>
  …
</TracePanel>;
```

`TracePanel.Main` now only lays out its toolbar, notices and spans. `TracePanel.Spans` shows "No spans found for this trace." itself, so a span view of your own in the `spans` slot always mounts and draws its own loading and empty states. The span search stays above an empty trace.
