---
'@mastra/editor': patch
---

Fixed stored agents ignoring their saved model list. An agent that only exists as a stored record, created in Studio or through the API, ran on its first model alone, so a failing model never fell back to the next one. It now runs its `modelList` in its saved order and skips entries that are turned off. An agent saved earlier whose `model` isn't the first entry of its list keeps running that `model` first. A conditional `model` keeps choosing per request and ignores the list. Agents defined in code already ran their list and are unchanged.

`editor.agent.update()` now keeps `model` and the first entry of `modelList` naming the same model, as the stored agent API does. Changing only `model` moves it to the front of the list and turns its entry on, so the agent runs the model you picked. `editor.agent.create()` follows the list: if `model` isn't its first entry, that entry becomes the `model`.
