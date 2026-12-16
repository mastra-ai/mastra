---
'@mastra/factory': patch
---

Fixed duplicate "finished" reports when a Factory session is loaded in more than one process. When a run ended without a report from its agent, every process holding the session sent the followers its own report, and each one woke the follower. Now a follower gets one "finished" report per run, as long as the run end has a run id and the storage adapter stores a keyed notification once. If the process that stores the report stops before delivering it, the other process's send is a duplicate and the follower isn't woken for that run. Reports for failed runs and for runs waiting on a tool or an approval are unchanged, so more than one process can still send them.
