---
'@mastra/platform': patch
---

Managed agent runs and tool calls no longer send the signed-in user, their roles or their permissions to Mastra Platform. The server's auth middleware stores these in the request context, and `PlatformAgent` now leaves them out the same way workflow resume does. Your own request-context values still travel.
