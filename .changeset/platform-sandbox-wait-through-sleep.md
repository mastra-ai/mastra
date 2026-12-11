---
'@mastra/platform-workspace': minor
---

Fixed commands on a Platform sandbox failing with exit code 124 when the sandbox went to sleep while they ran. The command kept running, but the agent saw a timeout and often ran it again.

If the sandbox sleeps while an `executeCommand` call is waiting on a command, that call now wakes the sandbox, keeps waiting on the command that was already running (it isn't run again), and returns its real result. This works however many times the sandbox sleeps. A background process with no timeout lets the sandbox sleep: its wait fails with a `SandboxError` coded `SANDBOX_ASLEEP` saying it's paused, not ended, and the next wait (such as `get_process_output`) wakes the sandbox and picks it up again.

When a process's timeout runs out, the process and its children are now stopped, and it's reported as exit code 124 with `timedOut: true`.

A connection that drops and can't be restored throws `SandboxExecTransportError` instead of reporting a made-up exit code. `PlatformSandbox` now runs commands through its process manager, so the test-only `e2bExecRunner` option is gone.
