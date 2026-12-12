---
'@mastra/factory': patch
---

Fixed duplicate "finished" reports when a Factory session is loaded in more than one process. When a run ended without a report from its agent, every process holding the session sent the followers its own report, and each one woke the follower. Now a follower gets one "finished" report per run and is woken once, unless the run end has no run id. Failed runs and runs waiting on a tool or an approval are still reported by every process that holds the session, as before.
