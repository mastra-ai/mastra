---
'@mastra/playground-ui': minor
---

Added a Review view to the trace panel's side column, for the host's own review UI (for example annotations next to the trace's feedback and scores).

`TraceSideView` now includes `'review'`. If you keep an exhaustive `Record<TraceSideView, …>`, add a `review` entry to it.

```tsx
<TracePanel.Side defaultView="review">
  <TracePanel.SideView value="review" count={answers}>
    <MyReview traceId={traceId} />
  </TracePanel.SideView>
  <TracePanel.SideView value="messages">…</TracePanel.SideView>
</TracePanel.Side>
```
