---
'@mastra/core': patch
---

Agents with four or more state processors now share one thread read across the state processors of a model step and save all changed state signal tracking in one write before the model request, instead of one read per processor and one thread save per changed signal. Signals are still streamed one by one, in the same order. Agents with fewer state processors save as before.

The tracking is saved through the agent's memory and merged into the thread's latest metadata. The thread's `updatedAt` changes once per step that changed a signal, and not at all on a step where nothing changed. With `Memory` from `@mastra/memory`, the merge runs in the storage's own update: on `@mastra/pg` it locks the row, so metadata another writer saves during the step is kept across processes; on other stores it is kept only against other metadata updates of the same thread made through the same storage instance. A memory that keeps its threads elsewhere, behind an API for example, gets the tracking where its threads live: it reads the thread again and saves it, which keeps the metadata present at that read but not a write landing between the read and the save. If you write your own `MastraMemory` subclass, the new experimental `updateThreadMetadata` method is what this write calls; its default reads the thread and saves it through your `saveThread`.
