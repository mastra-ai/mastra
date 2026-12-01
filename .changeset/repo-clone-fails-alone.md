---
'@mastra/platform-workspace': patch
'@mastra/e2b': patch
---

Fixed multi-repository templates failing the whole build when one repository can't be cloned. With `continueOnSetupFailure: true`, a repository whose clone, fetch or checkout fails twice (for example, no access) now writes git's error to `.mastra-sandbox/clone-failed/<repo>`, skips its setup commands, and the build continues with the other repositories. A failed clone, fetch or checkout is tried once more after a few seconds, so a network blip doesn't fail the repository. The next build of a new commit tries the clone again.
