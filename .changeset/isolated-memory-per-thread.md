---
'@mastra/core': patch
'@mastra/server': patch
---

AgentController now saves the `isolatedMemory` session setting on each thread, like `thinkingLevel`, so it stays with the thread it was set on and doesn't carry into new threads or threads you switch to. A session tag can't set it, and thread metadata updates through the server keep the stored value.
