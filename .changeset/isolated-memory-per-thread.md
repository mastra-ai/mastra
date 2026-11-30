---
'@mastra/core': patch
'@mastra/server': patch
---

AgentController now saves the `isolatedMemory` session setting on each thread, like `thinkingLevel`, so it stays with the thread it was set on and doesn't carry into new threads or threads you switch to. A session tag can't set it, and thread metadata updates through the server keep the stored value.

`session.thread.create({ isolatedMemory: true })` writes the setting in the thread's first save, so no reader ever sees the new thread without it. Turning `isolatedMemory` on for a thread that already has messages now throws, because those messages may already be in another thread's memory.
