---
'@mastra/playground-ui': patch
---

Fixed the traces explorer reopening a trace's full thread by itself. After a link inside the thread opened another trace, coming back to the first trace (with "Go to previous trace", "Go to next trace" or a link) reopened its thread. The open thread is now part of the selection, as `threadOpen`, and opening another trace clears it. A host that keeps the selection, for example in the URL, restores the thread exactly as the reader left it.

```tsx
// Keep `threadOpen` with the rest of the selection, e.g. next to `scoreId` in the URL
<TracesExplorer
  selection={{ ...selection, threadOpen: searchParams.get('thread') === 'open' || undefined }}
  onChange={next => writeSelectionToUrl(next.selection)}
/>
```

`useTracesSelection()` adds `openThread()` and `closeThread()`. `useTracesExplorerPanel().openThread()` no longer takes a thread id: the panel reads it from the open trace.
