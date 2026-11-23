---
'@mastra/memory': patch
---

Fixed Observational Memory dropping a message that was saved in the same millisecond as the observation boundary, after the last message that was observed. The message was left out of the next turn and of the next Observer input, so it was never observed. Messages at the boundary are now decided by id.
