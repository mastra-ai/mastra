---
'@mastra/factory': patch
---

Factory now reads session statuses from storage as well as from its own process. A session shows working while a run in another process runs it, and waiting on an approval its run stored before Factory restarted. Runs this process holds still update a session's status the moment they change. A run whose process stopped stops showing working once its claim lapses.
