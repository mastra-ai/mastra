---
'@mastra/core': patch
---

Fixed `agent.generate()` and `agent.stream()` rejecting plain chat history with a union-typed role, such as `"user" | "assistant"`.
