---
'@mastra/playground-ui': patch
---

Fixed notification rows in the Factory transcript showing smaller and indented compared to the notification summary and activity lines around them. `NotificationActivity` now takes an `appearance` prop, and `appearance="inline"` draws it at the size of the transcript's other activity lines.
