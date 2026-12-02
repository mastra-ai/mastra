---
'@mastra/core': patch
---

Fixed process output step tripwires so rejected tool calls do not execute after an abort, including when processor retries are exhausted. Fixes #31986.
