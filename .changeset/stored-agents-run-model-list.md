---
'@mastra/editor': patch
---

Fixed stored agents ignoring their saved `modelList`. An agent that only exists as a stored record, created in Studio or through the API, called its `model` alone, so a failing model never fell back to the next one. It now calls its `model` first, as before, then the other enabled models of its `modelList` in order until one answers. A conditional `model` keeps choosing per request and ignores the list. Agents defined in code are unchanged.
