---
'@mastra/core': patch
---

Improved channel approvals to recognize who asked when their message is stored as a signal. With `approvalHold`, the asker's next message now declines the waiting approval and gets answered, and anyone else is told who the run waits on by name.
