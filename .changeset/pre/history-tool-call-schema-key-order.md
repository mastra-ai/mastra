---
'@mastra/core': patch
---

Fixed OpenAI reasoning models sometimes writing broken tool calls after seeing earlier calls in history. Earlier tool-call inputs are now sent with their keys in the order of the tool's input schema (keys the schema doesn't declare come last) instead of alphabetical order.
