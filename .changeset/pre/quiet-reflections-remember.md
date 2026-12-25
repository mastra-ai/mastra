---
'@mastra/oracledb': patch
'@mastra/mssql': patch
'@mastra/convex': patch
---

Fixed Observational Memory losing track of which messages it had already observed after a reflection. With `scope: 'resource'`, messages from other threads could appear in the prompt again, and a message saved in the same millisecond as the last observed one could be skipped.

**Convex:** redeploy your Convex functions after you upgrade, for example with `npx convex deploy`. The fix runs inside them.
