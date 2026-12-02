---
'@mastra/auth-workos': patch
---

Fixed WorkOS sign-in and session refresh. `@mastra/auth-workos` now uses an AuthKit session release that serializes the `Date` timestamps the WorkOS SDK returns, so sessions seal and reseal correctly and a refreshed user stays signed in instead of being reported as unauthenticated.

Fixes #32053.
