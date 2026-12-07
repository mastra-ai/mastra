---
'@mastra/playground-ui': patch
---

Added `EnvironmentBuildLog`, a build log viewer modelled on E2B's: elapsed time per line (hover for UTC), level column with a minimum-level filter, steps labelled `Step 8/15` with cached steps marked, the failed step highlighted, newest-first sorting, copy, and loading more lines as you scroll. `EnvironmentBuild` gains `failedStep`. `EnvironmentBuildHistory` now takes a `renderDetail(build)` for each expanded row and an optional `label`.
