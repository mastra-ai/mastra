---
'@mastra/factory': patch
---

Fixed retried session creation ignoring a different `visibility`. Creating a session with an existing `sessionId` and a `visibility` that doesn't match the session now returns 409 instead of the existing session. Retries that leave `visibility` out still return the session.
