---
'@mastra/platform-workspace': patch
'@mastra/e2b': patch
---

Fixed multi-repository templates failing the whole build when one repository can't be cloned. With `continueOnSetupFailure: true`, a repository whose clone, fetch or checkout fails (for example, no access) now writes git's error to `.mastra-sandbox/clone-failed/<repo>`, skips its setup commands, and the build continues with the other repositories. The next build of a new commit tries the clone again.
