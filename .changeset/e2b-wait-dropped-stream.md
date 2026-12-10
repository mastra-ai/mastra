---
'@mastra/e2b': patch
---

Fixed a background process's `wait()` reporting exit code 1 when its connection to the sandbox dropped. The process may still be running, so `wait()` now throws the connection error instead of making up an exit code. A process stopped for its timeout or an abort still returns a result as before.
