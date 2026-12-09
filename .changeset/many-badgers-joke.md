---
'@mastra/core': patch
---

Fixed a tool approval that stayed listed as waiting on another process after it was answered. When a session is reopened on a second process, such as during a deploy when old and new processes both serve requests, it offers the parked approval too. If the person then answered on the process that parked the call, the reopened session kept showing the approval as waiting. It now stops offering it once the call is answered.

A failed attempt to resume an approved call also no longer drops the approval when the follow-up check of the run's state briefly fails: the check is retried, and the approval is offered again so it can be retried.
