---
'@mastra/core': patch
---

`execute_command` with `foregroundDetachMs` set no longer moves a command to the background when its timeout stops it by the detach point. It waits for the result instead of returning the PID of a process that has already been stopped.
