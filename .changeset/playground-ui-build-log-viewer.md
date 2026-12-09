---
'@mastra/playground-ui': patch
---

Added `EnvironmentBuildLog`, a build log viewer built on `LogView`: times count up from the build's start (hover for the full time), per-level toggles that start without DEBUG and are remembered in the browser, step numbers like `8/15` with a lightning icon on steps loaded from cache, copy, and loading more lines as you scroll. A failed build opens at its failed step. Repository steps read as a status, the step number, the repository as a badge (full name on hover) and what the step did (`Cloned into /home/user/widgets`, `Setup pnpm i`), and a failed setup's output ends with its exit code. The workspace setup command reads as `Setup <command>` behind a folder icon. A running step shows a spinner and how long it has taken, lines a step wrote to stderr are marked, and E2B's build phases show by icon. `EnvironmentBuild` gains `failedStep`. `EnvironmentBuildHistory` now takes a `renderDetail(build)` for each expanded row and an optional `label`, shows how long ago each build ran, and keeps a build open when it finishes while you read it.

`LogView.List` gains `timeSince` to show times as seconds since a moment, and log lines gain an optional `content` to render instead of the plain message.

```tsx
import { EnvironmentBuildHistory, EnvironmentBuildLog } from '@mastra/playground-ui/components/EnvironmentBuild';

<EnvironmentBuildHistory
  builds={builds}
  error={historyError}
  renderDetail={build => <EnvironmentBuildLog build={build} lines={lines} live={live} caughtUp={caughtUp} error={error} onLoadMore={loadMore} />}
/>;
```
