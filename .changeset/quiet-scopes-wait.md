---
'@mastra/mysql': patch
---

Fixed Knowledge scope creation occasionally failing with `Deadlock found when trying to get lock` when several writers created scopes at the same time. Retries now wait a short random delay, so the colliding writers don't deadlock again.
