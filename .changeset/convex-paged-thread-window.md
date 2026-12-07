---
'@mastra/convex': patch
---

Reading a thread's messages one page at a time no longer loads the whole thread for every page. When a caller pages a single thread by `createdAt` and passes `includeTotal: false` (Observational Memory does this when it first reads a long history), Convex now reads only the rows up to the requested page through the `by_thread_created` index. In a 1,000-message thread, the first three 50-row pages read 51, 101 and 151 documents instead of 1,000 each.

If your deployed Convex functions are older than this package, reads fall back to the previous full-thread read until you run `npx convex deploy`.
