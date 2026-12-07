---
'@mastra/playground-ui': patch
---

`EnvironmentBuildLog` shows repository steps in plain words (`Clone acme/widgets`, `Set up widgets: pnpm i`) and replaces each `::mastra-repo-result` line with a status row such as `✓ Cloned acme/widgets into /home/user/widgets`. `EnvironmentBuildHistory` rows show how long ago each build ran, with the UTC time on hover.
