---
'@mastra/core': patch
---

Agents can write sequence items with the new `knowledge_sequence` tool: `append` adds an item to a sequence the agent can contribute to, and `edit`/`remove` change only items the agent wrote, at the version it last read. Scope owners can remove any item. Replies to a reply attach to the root item, timestamps are bounded to a minute ahead and a day back, and on ordered lists agents can place items with `position`, `after` or `before`. `knowledge_page` can now create a page as a sequence with `sequence: { orderBy }`; item schemas stay with importers and host code.
