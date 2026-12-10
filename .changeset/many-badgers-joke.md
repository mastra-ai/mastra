---
'@mastra/core': patch
---

Fixed approving a tool call from a second process, such as during a deploy when old and new processes both serve requests. The approval was accepted, but the process holding the run lost the approver's identity when it rebuilt the run's tools, so a credential check failed and the tool never ran. The resumed step now uses the approver's identity even when it arrives only under the legacy `user` key.

Also fixed a tool approval that stayed listed as waiting on a reopened session after it was answered on the process that parked the call. The reopened session now stops offering it as soon as the run continues. A failed attempt to resume an approved call no longer drops the approval when the follow-up check of the run's state briefly fails: the check is retried, and the approval is offered again so it can be retried.
