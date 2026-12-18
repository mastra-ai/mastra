---
'@mastra/core': patch
---

The `knowledge_sequence` tool now states the limits Core already enforces on an item: `title` and each link `title` are at most 300 characters (`maxLength`, and in the description so it survives providers that strip constraints), `links` holds at most 10, and `position` must match the position-key format. Models see the limits up front instead of having writes refused.
