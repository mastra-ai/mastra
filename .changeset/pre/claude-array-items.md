---
'@mastra/schema-compat': patch
---

Fixed a crash when validating Claude, DeepSeek and Meta tool calls with nonempty arrays whose JSON Schema omits `items`. Mastra now passes the array through to the original validator.
