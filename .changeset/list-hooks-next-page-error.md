---
'@mastra/react': patch
---

`useTraceQuery`, `useQuerySpans` and `useQueryThreads` now return `isFetchNextPageError`. It is true when the last next-page request failed, while the pages loaded before it stay in the data. Use it to keep the loaded rows on screen and offer a retry for the failed page, instead of replacing the list with an error.
