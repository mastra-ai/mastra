---
'@mastra/core': minor
'@mastra/platform-workspace': patch
---

Agents now hear when a Platform sandbox goes to sleep with one of their background processes still running, instead of the process looking stuck.

With `backgroundProcesses.notifyOnExit` on, the agent gets one notification saying the sandbox is asleep, not that the process ended. Calling `get_process_output` with `waitSeconds` wakes the sandbox and keeps waiting, and the usual exit notification follows. A `get_process_output` wait that a sleep cuts short says so instead of failing.
