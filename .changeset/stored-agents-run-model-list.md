---
'@mastra/editor': patch
---

Fixed stored agents ignoring their saved model list. An agent that only exists as a stored record, created in Studio or through the API, ran on its first model alone, so a failing model never fell back to the next one. It now runs its `modelList` in order and skips entries that are turned off. Agents defined in code already ran their list and are unchanged.
