---
'@mastra/core': patch
---

Fixed an evented agent run that finished being reported as failed to clients following the thread, when a message for the same thread arrived from another server while the run gave its answer. The message started the next run as soon as the server that started the first run read its end, while the worker was still saving that run's last step. The worker then lost the run, and followers got an error and a failed end after the run's full answer. The next run now starts once the worker has finished saving the first run.
