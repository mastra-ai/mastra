---
'@mastra/factory': patch
---

A session's command still running after 30 seconds now moves to the background, and the agent gets its PID to check on it, so a long build no longer holds the turn open while the sandbox sleeps.
