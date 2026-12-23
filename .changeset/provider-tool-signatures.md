---
'@mastra/core': patch
---

Fixed provider-executed tool calls losing their `signature` when the provider signs the call and its result separately, such as tool search in the Gemini Interactions API. Each one is now sent back with its own signature.
