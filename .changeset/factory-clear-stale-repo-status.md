---
'@mastra/factory': patch
---

Fixed repositories with no setup command keeping an old "Last build failed" badge in Factory settings. Once the environment build clones such a repository, it now shows as set up, which clears the old error.
