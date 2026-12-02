---
'@mastra/platform': patch
---

`PlatformMemory.saveMessages` now stores signal rows, keeping their type and metadata, the same way the reference Memory does. It used to drop them without an error, so signals saved outside a run, such as idle-thread signals and run-failure notices, were gone after a reload. Transient signals are still skipped.
