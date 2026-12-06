---
'@mastra/core': patch
---

`mastra.shutdown()` now waits for memory background work before it closes storage. Before this, a buffered observation or reflection still running at shutdown could fail against a closed store, leaving no saved observation and a stuck buffering flag. Shutdown now awaits `settled()` on every memory an agent resolved or the memory registry holds, including memory from dynamic factories (the factory is not called again). The wait shares the existing `drainTimeout` deadline; past it, shutdown logs a warning and finishes teardown, and unfinished memory writes may still fail. A memory whose `settled()` rejects is logged and does not stop the rest of shutdown.
