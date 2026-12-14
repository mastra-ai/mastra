---
'@mastra/code-sdk': patch
---

Sessions connected to a Factory now report the current thread's "Always allow" grants from `getGrants()` and can revoke one with `revokeCategoryGrant(category)`. Background threads woken by a notification also restore their saved grants.
