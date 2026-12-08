---
'@mastra/core': patch
---

Fixed Auto-approve turning back on after a session is rebuilt. A session's Auto-approve (`yolo`) and smart editing choices now survive a restart, idle unload, or another worker picking the session up, and carry over to new threads and thread switches. When a session has a thread named after it (`threadId === sessionId`), that thread holds the session's settings, so a rebuild reads the latest choice whichever thread it resumes on.

Settings changed before this update were never saved, so a session that already had Auto-approve off comes back with it on after its next rebuild. Turn it off again once after upgrading and it stays off from then on.
