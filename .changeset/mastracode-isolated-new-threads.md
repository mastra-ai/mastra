---
'@mastra/code-sdk': minor
'mastracode': minor
---

Added a "New threads: isolated memory" setting in `/settings`. When it's on, every new thread starts with no memory of earlier threads: its observations and recall stay inside the thread. Threads that share memory can still recall its messages. Each thread records its memory scope in its metadata when it's created and keeps it, so changing the setting only affects threads created afterward. A cloned thread keeps its source thread's scope. If an isolated thread's scope can't be saved, its next run stops with an error instead of falling back to shared memory.
