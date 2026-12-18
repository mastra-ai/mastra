---
'@mastra/convex': patch
---

Background tasks now store their delivery counts, `deliveryAttempts` and `maxDeliveryAttempts`, so the background task manager counts crashes apart from tool errors. The background task table gains two optional fields, so run `npx convex deploy` after upgrading. Rows written before upgrading read both as unset.

Requires `@mastra/core` 1.90.0 or later.
