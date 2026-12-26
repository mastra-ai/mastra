---
'@mastra/core': patch
'@mastra/memory': patch
'@mastra/server': patch
---

Fixed replies moving behind a notification or other signal that arrived after the reply had started. The next run now loads them in the order the model already saw. The save-messages endpoint appends messages with no `createdAt` after earlier messages on the thread, even when the client clock runs ahead.
