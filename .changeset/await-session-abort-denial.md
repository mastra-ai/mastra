---
'@mastra/core': patch
'@mastra/server': patch
---

Fixed a race where reading a thread right after aborting a session could still show a parked tool call as pending instead of denied. `session.abort()` now returns a promise that resolves once those tool calls are stored as denied, and the session abort endpoint waits for it before replying.

```ts
await session.abort();
const messages = await session.thread.listMessages({ threadId });
// the parked tool call is now stored as `output-denied`
```
