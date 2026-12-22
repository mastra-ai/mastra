---
'@mastra/factory': minor
---

Added `sessionStatuses` to `GET /web/factory/projects/:id/session-activity`. It maps each session the reader can see to its own status (`waiting`, `working` or `initializing`), by the id its row goes by, and leaves out idle and finished sessions. A host whose sidebar lists its own sessions can read statuses there, so its rows and the board's cards come from the same answer.

```ts
const response = await fetch(`/web/factory/projects/${factoryProjectId}/session-activity`);
const { sessionStatuses } = await response.json();
// { "session-1": "waiting", "session-2": "working" }
```

`sessionActivity()` from `@mastra/factory/session/session-row-view` takes an optional `sessionStatuses` fact. A caller that passes none gets an empty map. A host that mounts the session row routes doesn't call it.
