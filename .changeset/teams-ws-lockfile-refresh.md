---
'@mastra/teams': patch
---

Updated the locked `ws` 7.x version used by the Microsoft Teams adapter from `7.5.13` to `7.5.14`. The `@mastra/teams` API and its published dependency ranges are unchanged. `ws` 7.5.14 now caps automatic pong responses that are waiting to be sent, and closes connections that go over the cap. Projects that use `@mastra/teams` pick this up when their own lockfile resolves `ws` to `7.5.14` or later.
