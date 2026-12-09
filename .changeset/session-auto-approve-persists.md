---
'@mastra/core': patch
---

Fixed Auto-approve turning back on after a session is rebuilt. A session's Auto-approve (`yolo`) and smart editing choices now survive a restart, idle unload, or another worker picking the session up, and carry over to new threads and thread switches. Each change is saved on the session's active thread, tagged with the session ID, and a rebuilt session restores the newest values it saved, whichever thread it resumes on. A new session keeps the defaults, even when it resumes a thread another session used, sessions that share a thread each keep their own saved values, and controllers that share storage keep separate values even for the same session ID. If saved values can't be read during a rebuild, the session waits to restore them rather than saving defaults over them. Agent runs ignore `permissionRules` and saved session settings passed in `memory.thread.metadata`, so a run cannot turn Auto-approve back on for a session.

Settings changed before this update were never saved, so a session that already had Auto-approve off comes back with it on after its next rebuild. Turn it off again once after upgrading and it stays off from then on.
