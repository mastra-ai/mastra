---
'@mastra/vercel': patch
---

Fixed `kill()` and spawn timeouts in `VercelSandbox` leaving child processes running. Stopping a command such as `sleep 30 | cat` now also stops the processes it started.
