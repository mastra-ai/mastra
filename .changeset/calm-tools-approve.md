---
'@mastra/core': patch
---

Fixed parked tool approval reconciliation so failed automatic approval dispatches are retried and results discovered for a previous active thread are not applied after the Session switches threads.
