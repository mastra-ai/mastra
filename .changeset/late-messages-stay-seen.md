---
'@mastra/memory': patch
---

Fixed Observational Memory skipping a message saved in the same millisecond as the last message of a buffered observation, or in the next one. With async buffering, which is on by default, that message disappeared from the agent's context and was never observed. It now stays in context until it is observed, once.
