---
'@mastra/core': patch
---

Fixed experiments on dataset items saved from a chat. The experiment replayed the message with its original id, so the item failed with "A message cannot change thread or resource ownership". With `@mastra/memory` before 1.43.0, the message moved out of its chat instead. Experiments now replay the message as a new one.
