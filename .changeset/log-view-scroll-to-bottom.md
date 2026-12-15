---
'@mastra/playground-ui': minor
---

Added an opt-in `scrollToBottom` prop to `LogView.List`. When set, a button appears while the reader is scrolled away from the last line and jumps back to it. The environment build log turns it on, so long builds no longer need manual scrolling to reach the latest output.

```tsx
<LogView.List logs={logs} logIdMap={logIdMap} order="oldest-first" scrollToBottom />
```
