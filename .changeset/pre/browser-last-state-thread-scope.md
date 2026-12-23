---
'@mastra/core': patch
'@mastra/agent-browser': patch
---

Fixed browser state leaking between threads when a browser uses `scope: 'thread'`. `getLastBrowserState(threadId)` now returns `undefined` for a thread with no saved state, instead of another thread's tabs. Agents no longer see another thread's last URL in their browser context.
