---
'@mastra/platform-workspace': patch
---

Fixed commands on a Platform sandbox failing with exit code 124 when the sandbox went to sleep while they ran. The command kept running, but the agent saw a timeout and often ran it again. Commands now wake the sandbox, reconnect to the same command, and return its real result, through as many sleeps as it takes. A connection that drops and can't be restored throws `SandboxExecTransportError` instead of reporting a made-up exit code. That error's `wsEndpoint` is now optional, since a dropped connection may have no lease to report.
