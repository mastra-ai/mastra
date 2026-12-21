---
'@mastra/vercel': patch
---

Fixed `VercelSandbox.executeCommand(command)` failing when called without `args` or with an empty `args` array. The string is now run through a shell (`sh -c`), as the workspace sandbox contract documents, so commands like `executeCommand('echo hello && pwd')` work. Calls with an empty `args` array also use the shell; only non-empty `args` run the binary directly.
