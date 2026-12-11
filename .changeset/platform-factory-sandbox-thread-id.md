---
'@mastra/platform-workspace': patch
---

`PlatformFactorySandbox` now passes the session's thread ID to the Platform sandbox it creates, so a newly created session sandbox can be found from the ID in the session's URL. Existing sandboxes aren't tagged.
