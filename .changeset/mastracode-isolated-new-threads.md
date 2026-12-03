---
'@mastra/core': minor
'@mastra/code-sdk': minor
'mastracode': minor
---

Added a "New threads: isolated memory" setting in `/settings`. When it's on, every new thread starts with no memory of earlier threads: its observations and recall stay inside the thread. Threads that share memory can still recall its messages. Each thread records its memory scope in its metadata when it's created and keeps it, so changing the setting only affects threads created afterward. A cloned or forked thread keeps its source thread's scope.

In `@mastra/core`, `AgentController` now accepts `metadata` on `session.thread.create()` and `controller.createSession()`, `defaultThreadMetadata` for new thread defaults, and `threadDerivedStateKeys` so host-declared thread-scoped state keys persist, hydrate on switch/resume, isolate per thread in execution views, and carry onto clones and forked subagents.
