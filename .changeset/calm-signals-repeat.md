---
'@mastra/core': patch
---

Fixed agent runs with Observational Memory stopping with "Generated message persistence requires every input message ID to be present exactly once." This happened when a run received the same message twice, for example after a signal delivery timed out and was retried. The message is now saved once and the run continues.

Fixed an edited tool result being dropped when a processor adds a copy of an earlier tool message to the message list. The later result is now shown to the model and saved.

Fixed a finished background tool result staying hidden from the model when a durable run resumes with the earlier "running" placeholder already in its history.
