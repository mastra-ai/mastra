---
'@mastra/platform-workspace': patch
---

Commands that fail because the sandbox stopped responding, was shut down, or lost its connection now say so, so the agent gets a clear reason instead of a raw timeout. A command with a time limit on a sandbox that stops responding now fails 10 seconds after its limit instead of waiting up to a minute. `SandboxDestroyedError` is now a `SandboxError` with code `SANDBOX_GONE`, and an unresponsive sandbox throws a `SandboxError` named `SandboxUnresponsiveError` with code `SANDBOX_UNRESPONSIVE`.
