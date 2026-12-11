---
'@mastra/code-sdk': patch
---

`LazyNotificationsStorage` now forwards `createNotificationOnce()` and `claimNotificationSchedule()` to the store it wraps, like its other notification methods.
