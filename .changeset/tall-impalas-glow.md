---
'@mastra/playground-ui': minor
---

Added conversation replay support to the shared experiments and thread components. `ExperimentsComparison` offers a Threads view and side-by-side playback for conversation results, and `ExperimentResultPanel` opens a saved conversation as a read-only chat. The thread list and thread page accept a replay action from the host app:

```tsx
<AgentThreadPage
  {...props}
  threadListFeatures={{
    canReplayThread: true,
    renderReplayDialog: (thread, onClose) => <MyReplayDialog threadId={thread.id} onClose={onClose} />,
  }}
  threadHeaderSlot={<MyReplayButton />}
/>
```
