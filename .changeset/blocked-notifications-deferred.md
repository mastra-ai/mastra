---
'@mastra/core': patch
---

Fixed notifications being marked as delivered, or counted as failed delivery attempts, when another run was holding the thread. These notifications now stay pending and are retried on the next dispatch pass without using up their delivery attempts.
