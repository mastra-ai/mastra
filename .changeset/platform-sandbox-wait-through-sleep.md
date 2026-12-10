---
'@mastra/platform-workspace': patch
---

Fixed commands on a Platform sandbox failing with exit code 124 when the sandbox went to sleep while they ran. The command kept running, but the agent saw a timeout and often ran it again. `executeCommand` now wakes the sandbox, reattaches to the same command, and returns its real result. The same applies when the connection's access token expires mid-command.
