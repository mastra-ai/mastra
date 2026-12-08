---
'@mastra/factory': patch
---

Fixed session messages past the rate cap being lost on a restart or deploy. They now wait in the notification store instead of server memory and are delivered after the restart, usually within about a minute of the time the sender was given, as long as the storage has the schedules domain, which every bundled storage has. A session still gets 10 delivery slots per 10 minutes on one session thread, but after a dispatcher outage overdue messages can arrive together. With auth disabled, a held message for a session that isn't loaded waits until something else loads that session.

The agent controller notifications route (`POST /api/agent-controller/:controllerId/sessions/:sessionId/notifications`) now answers 403 to a notification with source `factory-session`. Only Factory's messaging tools can send those, so a caller can no longer forge messages that count against another session's rate cap.
