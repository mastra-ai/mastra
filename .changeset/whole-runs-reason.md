---
'@mastra/core': patch
---

Fixed `onFinish` on durable agents leaving `reasoning`, `reasoningText`, and `sources` empty. They now collect every step's reasoning and sources, as they do for agents that don't run durably.
