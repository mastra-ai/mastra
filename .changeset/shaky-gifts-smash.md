---
'@mastra/playground-ui': patch
---

Fixed "Add to dataset" filling the input with raw JSON for a trace that started from a chat message. The input is now the text the user sent. A message with attached files keeps them.
