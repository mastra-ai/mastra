---
'@mastra/redis-streams': patch
---

Fixed `trimTopic()` deleting events that the same run published after the trim started.
