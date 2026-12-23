---
'@mastra/vercel': patch
---

Fixed `handle.wait()` hanging after a timeout or `handle.kill()` when a child process (for example `sleep 30 | cat`) still held stdout/stderr open. `wait()` now returns within about a second of the kill with the output collected so far.
