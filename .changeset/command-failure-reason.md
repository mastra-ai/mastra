---
'@mastra/core': patch
---

A failed `execute_command` now records why it failed. The command's exit record gets a `reason` (`timed_out`, `aborted`, `sandbox_unresponsive`, `sandbox_gone`, `connection_lost`, `sandbox_asleep`, `sandbox_start_failed` or `unknown`), and for sandbox failures the agent is told what to do next, for example to run fewer jobs at once or restart the sandbox. The command's trace span carries the same `reason` along with `timedOut` and `killed`, and a command that fails to run now marks its span as an error with the error message. A command that simply exits with a non-zero code has no reason. Sandbox providers report a reason by throwing an error whose `code` is one of `TIMEOUT`, `ABORTED`, `SANDBOX_ASLEEP`, `SANDBOX_UNRESPONSIVE`, `SANDBOX_GONE`, `SANDBOX_CONNECTION_LOST`, `START_FAILED` or `NOT_READY`. A failed `onStart` hook now throws a `SandboxError` with code `START_FAILED`.
