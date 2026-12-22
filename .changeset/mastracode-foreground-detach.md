---
'@mastra/code-sdk': patch
---

An agent's command still running after 30 seconds now moves to the background, and the agent gets its PID to check on it with `get_process_output`. Long builds and test runs no longer hold the agent's turn open, including while a sandbox sleeps under them. Workflow shell steps still wait for the command and get its output.
