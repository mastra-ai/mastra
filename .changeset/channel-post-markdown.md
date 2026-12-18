---
"@mastra/core": patch
---

Channel posting tools (`postMessage`, `postChannelMessage`, and `sendDirectMessage`) now tell agents to pass `{ markdown: "..." }` to render links and emphasis. Plain strings and `{ raw: ... }` bodies keep their existing behavior.
