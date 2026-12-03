---
'@mastra/core': patch
---

Fixed answering a tool approval from a second process. When a session waiting on a tool approval was reopened on another process, such as during a deploy when old and new processes both serve requests, that process approved the call itself using its own default auto-approve setting, failed, and left nothing to answer, so the person's approval was rejected and the tool never ran. The reopened session now waits until the parked call is saved, applies only saved rules (not auto-approve or session grants), and offers the call to the person, whose answer resumes the run once. If the person answers on the process that parked the call instead, the reopened session stops offering it.
