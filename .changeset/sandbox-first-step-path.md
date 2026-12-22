---
'@mastra/code-sdk': patch
---

Fixed the model being told that files are at an empty path before a remote sandbox has started. The workspace instructions now leave the path out until it is known, and asking for them never starts the sandbox.
