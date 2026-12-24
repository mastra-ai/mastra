---
'@mastra/core': patch
---

Fixed file-based agent schedules running on the wrong agent, or with an empty prompt, when two registered agents share an ID. A schedule now runs on the agent that declares it.
