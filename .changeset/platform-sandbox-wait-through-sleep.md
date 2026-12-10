---
'@mastra/platform-workspace': patch
---

Fixed commands on a Platform sandbox failing with exit code 124 when the sandbox went to sleep while they ran. The command kept running, but the agent saw a timeout and often ran it again.

A command with a timeout now wakes the sandbox, reconnects to the same command, and returns its real result, through as many sleeps as it takes. A command or process with no timeout lets the sandbox sleep: its wait fails with a `SandboxError` coded `SANDBOX_ASLEEP` saying it's paused, not ended, and the next wait (such as `get_process_output`) wakes the sandbox and picks it up again.

A connection that drops and can't be restored throws `SandboxExecTransportError` instead of reporting a made-up exit code. That error's `wsEndpoint` is now optional, since a dropped connection may have no lease to report.
