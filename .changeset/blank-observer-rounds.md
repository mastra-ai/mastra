---
'@mastra/memory': patch
---

An empty Observer reply no longer stops the turn under `failurePolicy: 'abort'`. Retry blank Observer notes once and keep the messages in context for another round. If both rounds return no notes, warn and move past only the unchanged messages from the first round. Forced context recovery uses one round.
