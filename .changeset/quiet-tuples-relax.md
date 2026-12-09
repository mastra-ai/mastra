---
'@mastra/memory': patch
---

Fixed agent runs failing with "A mixed generated-message batch must preserve same-thread tuple order." when a save that includes the model's reply also carries input rows out of time order with each other. This happened when Mastra Code added a reminder anchored before another input message after a long pause, or when you sent a message while a long reply was streaming and observational memory had already buffered part of it. Only rows listed after a generated message now have to sort after it.
