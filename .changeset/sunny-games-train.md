---
'@mastra/factory': patch
---

Fixed session messages past the rate cap being lost on a restart or deploy. A session can still send at most 10 messages to one session thread in 10 minutes. Messages past that now wait in the notification store instead of server memory, so they are still delivered when their time comes after the server restarts. A held message usually arrives within about a minute of the time the sender was given.
