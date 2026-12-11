---
'@mastra/code-sdk': patch
---

A command still running after 30 seconds now moves to the background, and the agent gets its PID to check on it with `get_process_output`. Long builds and test runs no longer hold the agent's turn open, including while a sandbox sleeps under them.
