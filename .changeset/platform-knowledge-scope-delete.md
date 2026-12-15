---
'@mastra/platform': patch
---

`PlatformKnowledge` can delete Knowledge scopes. Each deletion chunk goes to the Knowledge service as one operation, which runs it in its own transaction. A service that doesn't serve it reports scope deletion as unsupported, and an over-limit scope fails with `KnowledgeScopeDeleteTooLargeError`.
