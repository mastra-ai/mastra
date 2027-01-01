---
'@mastra/core': patch
---

Keep a new reply separate from another run's stored reply when the question sorts before it. This prevents a later save from erasing an answer or reverting a completed tool call. A run still recognizes its own replies after memory replaces them with updated copies.
