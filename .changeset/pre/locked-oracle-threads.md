---
'@mastra/oracledb': patch
---

Prevent simultaneous thread updates from losing metadata in Oracle. Changing only the title now leaves metadata untouched.
