---
'@mastra/core': patch
---

Replayed tool calls now send their arguments in the key order the model wrote them, including nested objects, after a resumed run and after a thread is reloaded. Before, history sorted the keys or moved them to the tool schema's order. The order is saved with the message in the existing provider metadata, without argument names or values, so no migration is needed. Messages saved before this release keep the order they had, and a call falls back to that order when its argument keys were changed after the model wrote them.
