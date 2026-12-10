---
'@mastra/e2b': minor
---

Background processes on `E2BSandbox` no longer get a default timeout. A process started with `processes.spawn()` runs until it exits or is killed, unless it is given a `timeout`. The sandbox `timeout` option now bounds only commands run to completion with `executeCommand`, the same as on `LocalSandbox`. Before, it also stopped background processes such as dev servers after 5 minutes by default. `E2BProcessManager` no longer takes a `defaultTimeout` option: `E2BSandbox` builds its own process manager, so the option never reached a sandbox.

When a process's timeout runs out, the process and its children (such as the dev server behind `npm run dev`) are now stopped, and it's reported like a timeout in a local sandbox: exit code 124, `timedOut: true`, and "Process timed out after …ms" in stderr.

A process's `wait()` no longer reports exit code 1 when its connection to the sandbox drops. The process may still be running, so `wait()` throws the connection error instead.
