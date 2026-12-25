---
'@mastra/auth-workos': patch
---

Fixed `getUser()` returning a user without their organization memberships. FGA checks need them, for example when a queued message runs after its sender's request ended.
