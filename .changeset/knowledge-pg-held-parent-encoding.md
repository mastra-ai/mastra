---
'@mastra/pg': patch
---

Refuse held sequence replies whose pending parent ID PostgreSQL cannot store. Report-mode batches keep valid siblings; default-mode batches still throw and roll back.
