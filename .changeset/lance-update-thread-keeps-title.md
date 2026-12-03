---
'@mastra/lance': patch
---

Fixed `updateThread` undoing a thread rename made while it ran. It read the thread, then wrote the whole row back, so a title set in between was lost. It now writes only the columns it was given (an omitted title or metadata is left as stored), and the Lance store declares `supportsPartialThreadUpdate`.
