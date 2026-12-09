---
'@mastra/server': patch
---

Fixed Agent Controller thread messages coming back newest-first when the controller has memory configured. `GET /agent-controller/:controllerId/sessions/:sessionId/threads/:threadId/messages` again returns the deprecated `limit` page oldest-first, honors `orderBy` in both directions, and returns system-reminder messages, so a full page is no longer cut short and older history stays reachable.
