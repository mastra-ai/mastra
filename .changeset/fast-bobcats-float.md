---
'@mastra/core': patch
---

Agents with four or more state processors now read the memory thread once per model step and save all changed state signal tracking in one write before the model request, instead of one read per processor and one thread save per changed signal. Signals are still streamed one by one, in the same order. Agents with fewer state processors save as before.

The tracking is saved through the agent's memory and merged into the thread's latest metadata, so metadata written by something else during the step is kept, and the thread's `updatedAt` changes once per step. A memory that keeps its threads elsewhere, behind an API for example, gets the tracking where its threads live. If you write your own `MastraMemory` subclass, the new experimental `updateThreadMetadata` method is what this write calls; its default reads the thread and saves it through your `saveThread`.
