---
'@mastra/core': patch
---

Agents with four or more state processors now read the memory thread once per model step and save all changed state signal tracking in one write before the model request, instead of one read per processor and one thread save per changed signal. Signals are still streamed one by one, in the same order.

The tracking is merged into the thread's latest stored metadata, so metadata written by something else during the step is kept instead of overwritten, and the thread's `updatedAt` changes once per step. On this path the save no longer re-applies a string `metadata.workingMemory` to the resource, which each state signal save used to do with a value read earlier in the step. Agents with fewer state processors save as before. Memories that keep threads outside their storage still get the tracking through their own `saveThread`, once per step.
