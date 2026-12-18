---
'@mastra/core': patch
---

The `knowledge_sequence` tool now states and checks the limits Core already enforces on an item. Item and link titles allow at most 300 UTF-16 code units (an emoji counts as two). Longer titles return a tool validation error instead of failing in storage. Items allow at most 10 links, and an explicit `position` must match the position-key format.
