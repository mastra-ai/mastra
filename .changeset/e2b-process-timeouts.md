---
'@mastra/e2b': minor
---

Fixed the `E2BSandbox` `timeout` option stopping commands and background processes. It sets how long E2B keeps the VM alive, but it was also applied to every process, so dev servers and long builds were stopped after 5 minutes by default. Commands and processes now run until they exit, are killed, or reach a `timeout` passed to that command. `E2BProcessManager` no longer takes a `defaultTimeout` option, since `E2BSandbox` builds its own process manager and the option never reached anything else.

When a process's timeout runs out, the process and its children (such as the dev server behind `npm run dev`) are now stopped, and it's reported like a timeout in a local sandbox: exit code 124, `timedOut: true`, and "Process timed out after …ms" in stderr.

A process's `wait()` no longer reports exit code 1 when its connection to the sandbox drops. The process may still be running, so `wait()` throws the connection error instead.
