---
'@mastra/editor': patch
---

Fixed stored agents ignoring their saved model list. An agent that only exists as a stored record, created in Studio or through the API, ran on its first model alone, so a failing model never fell back to the next one. It now runs its saved `model` first, then the other entries of its `modelList` in order, and skips entries that are turned off. Editing only `model` still changes the model that runs first. A conditional `model` keeps choosing per request and ignores the list. Agents defined in code already ran their list and are unchanged.
