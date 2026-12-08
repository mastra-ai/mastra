---
'@mastra/factory': patch
---

Fixed session messages past the rate cap being lost on a restart or deploy. They now wait in the notification store instead of server memory and are delivered after the restart, usually within about a minute of the time the sender was given. A session still gets 10 delivery slots per 10 minutes on one session thread, but after a dispatcher outage overdue messages can arrive together. With auth disabled, a held message for a session that isn't loaded waits until something else loads that session.
