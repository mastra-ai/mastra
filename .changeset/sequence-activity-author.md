---
'@mastra/core': patch
---

Knowledge sequence activity now records the author supplied to `knowledge.createTools({ author })` for appends, edits and removals. The agent still owns the item and remains the default author.
