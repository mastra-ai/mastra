---
'@mastra/core': patch
---

Fixed Stop not cancelling a durable agent run that was started by `agent.sendSignal` or `agent.sendNotificationSignal` waking an idle thread. Previously the run was marked aborted but kept running, finished its tools and reply, and saved the full response. Stop now cancels the run, including when it runs on a separate worker process. Detaching a session (`localOnly`) still lets the durable run continue.
