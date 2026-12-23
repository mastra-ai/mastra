---
'@mastra/code-sdk': patch
---

Fixed the workspace instructions of a `SandboxFilesystem` with a lazy `workdir` changing after the sandbox starts, which made the next model call miss the provider's prompt cache. The instructions now describe paths relative to the workspace root for the whole session.
