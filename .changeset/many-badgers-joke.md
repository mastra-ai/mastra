---
'@mastra/core': patch
---

Fixed approving a tool call from a second process, such as during a deploy when old and new processes both serve requests. The approval was accepted, but the process holding the run lost the approver's identity when it rebuilt the run's tools, so a credential check failed and the tool never ran. The resumed step now uses the approver's identity even when it arrives only under the legacy `user` key.
