---
'@mastra/playground-ui': patch
---

Fixed the agent chat's working indicator jumping around while a reply streams. The dot now shows only while the agent has not drawn anything yet, and no longer comes back lower down between steps once text or a tool call has appeared.
