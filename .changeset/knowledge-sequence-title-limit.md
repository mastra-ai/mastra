---
'@mastra/core': patch
---

The `knowledge_sequence` tool now states and checks the limits Core already enforces on an item: `title` and each link `title` are at most 300 UTF-16 code units (an emoji counts as two), checked at the tool boundary with the same measure storage uses so an over-long title comes back as a tool validation error; `links` holds at most 10, and `position` must match the position-key format.
