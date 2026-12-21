---
'@mastra/core': patch
---

Fixed `MessageHistory.persistMessages` never notifying the thread when the save went through a `persistMessagesHook`. Hook-backed saves (used by Observational Memory, which saves each step of a run) now report the save like the plain storage path does, so the parts a step save already holds are trimmed from the run's live buffer instead of being replayed to subscribers that join during a later step.
