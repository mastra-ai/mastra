---
'@mastra/factory': minor
---

Added `sessionStatuses` to `GET /web/factory/projects/:id/session-activity`. It maps each session the reader can see to its own status (`waiting`, `working` or `initializing`), by the id its row goes by, and leaves out idle and finished sessions. A host whose sidebar lists its own sessions can read statuses there, so its rows and the board's cards come from the same answer.

`sessionActivity()` from `@mastra/factory/session/session-row-view` takes the new `sessionStatuses` fact. A host that mounts the session row routes doesn't call it.
