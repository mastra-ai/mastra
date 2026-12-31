---
'@mastra/editor': patch
---

Fixed `editor.agent.create()` and `editor.agent.update()` letting a stored agent's `model` and `modelList` name different first models. They now follow the same rule as the stored agents API: a changed `model` goes to the front of the list, and a changed first enabled entry becomes the `model`.
