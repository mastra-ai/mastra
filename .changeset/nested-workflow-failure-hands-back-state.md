---
'@mastra/core': patch
---

Fixed a failed nested workflow losing the state its completed steps had set. The parent run's result now includes that state when you pass `outputOptions: { includeState: true }`, so you can see what was done before the failure.
