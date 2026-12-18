---
'@mastra/client-js': minor
---

Added `sessionStatuses` to the Factory session activity answer: each session's own status (`waiting`, `working` or `initializing`), by session id, for the sessions that are neither idle nor done. Factory servers that predate it leave it out.

```ts
const { sessionStatuses } = await client.getFactory(factoryProjectId).sessionActivity();
const status = sessionStatuses?.[sessionId]; // 'waiting', 'working', 'initializing' or undefined
```
