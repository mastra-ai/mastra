---
'@mastra/playground-ui': patch
---

`EnvironmentBuildLog` takes an optional `focusRepo` that scrolls to that repository's failed or setup step, reading more of the log until it appears. `EnvironmentBuildHistory` takes `openLatest` to open the newest build whatever its status, and `RepositoryList` items take `lastBuildErrorLink` to show a link under a repository's build error. `EnvironmentBuildHistory`'s `renderDetail` is optional again: without it, an opened build shows the error and log lines it already carries.
