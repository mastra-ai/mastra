---
'@mastra/playground-ui': patch
---

Added `EnvironmentBuildLog`, a build log viewer modelled on E2B's: elapsed time per line (hover for UTC), level column with a minimum-level filter that starts at INFO and is remembered in the browser, steps labelled `Step 8/15` with cached steps marked, the failed step highlighted, newest-first sorting, copy, and loading more lines as you scroll. Repository steps read in plain words (`Cloned acme/widgets into /home/user/widgets`, `Failed to set up widgets: pnpm i`), each ending in a check or cross once the step reports how it went. `EnvironmentBuild` gains `failedStep`. `EnvironmentBuildHistory` now takes a `renderDetail(build)` for each expanded row and an optional `label`, shows how long ago each build ran, and keeps a build open when it finishes while you read it.
