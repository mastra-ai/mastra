---
'@mastra/core': patch
---

`buildBasePrompt()` now leaves the git line out when `gitBranch` is omitted. Pass an empty string to keep `Not a git repository`.
