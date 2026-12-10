---
'@mastra/platform-workspace': patch
'@mastra/e2b': patch
---

Fixed a process's timeout leaving behind what the process started, and being reported as a plain failure. When the timeout runs out, the process and its children (such as the dev server behind `npm run dev`) are now stopped, and it's reported like a timeout in a local sandbox: exit code 124, `timedOut: true`, and "Process timed out after …ms" in stderr.

Background processes no longer get a default timeout: a process started with `processes.spawn()` runs until it exits or is killed, unless it is given a `timeout`. The sandbox `timeout` option now bounds only commands run to completion with `executeCommand`, the same as on `LocalSandbox`. Before, on `E2BSandbox` (5 minutes by default) it also stopped background processes such as dev servers. `E2BProcessManager` no longer takes a `defaultTimeout` option: `E2BSandbox` builds its own process manager, so the option never reached a sandbox.
