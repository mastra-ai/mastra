---
'@mastra/memory': patch
---

Fixed two cases where Observational Memory state outlived the messages or record it described:

- After clearing a thread's Observational Memory, the agent no longer loses the earlier conversation on the next turn. If a thread is already affected, clear it again to repair it.
- `copyThread()` and `cloneThread()` with `messageLimit` or `messageFilter` no longer carry over observations about messages that were left out. The copied messages are observed again from the start. Copies that share resource-scoped Observational Memory with their source still share it.

Fixes [#28872](https://github.com/mastra-ai/mastra/issues/28872).
