---
'@mastra/server': patch
---

A2A `message/send` (`configuration.historyLength`) and `tasks/get` (`historyLength`) now trim the returned task history to the most recent N messages, like `tasks/list` already did. The stored task is unchanged.
