---
'@mastra/vercel': patch
---

Fixed `VercelSandbox.executeCommand(command)` failing when called without `args`. The string is now run through a shell (`sh -c`), as the workspace sandbox contract documents, so commands like `executeCommand('echo hello && pwd')` work. Calls with `args` still run the binary directly.
