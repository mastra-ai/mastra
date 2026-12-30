---
'@mastra/react': patch
---

`useAgentMessages` now keeps a thread's messages in the query cache after the thread closes, for as long as your query client keeps unused data (five minutes by default). Opening the thread again returns them right away and loads the latest ones in the background. To drop them on close as before, pass `queryOptions: { gcTime: 0 }`. Deleting a thread with `useDeleteThread` drops them too.
