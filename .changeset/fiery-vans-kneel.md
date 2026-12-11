---
'@mastra/memory': patch
---

Saving or updating messages on a thread that has no branches makes fewer database round trips. Each save now reads the thread, whether it has branches, and the stored messages in one batch instead of one read after another. Agents with Observational Memory save at every model step, so each step gets faster, and Observational Memory also reads the thread once instead of twice per step. Saving to a thread that has branches still checks every branch point as before.
