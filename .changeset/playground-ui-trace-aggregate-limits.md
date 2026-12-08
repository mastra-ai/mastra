---
'@mastra/playground-ui': patch
---

Fixed dashboards and the traces and spans histograms bundling server-only code into the browser. They imported trace aggregate limits from `@mastra/core/storage`, which loads Node-only modules, so an app's dev server could fail to load them. They now import from `@mastra/core/storage/trace-aggregate-limits`.

`@mastra/playground-ui` now requires `@mastra/core >=1.88.0-alpha.4 <2.0.0-0`, the release that adds that import. Upgrade `@mastra/core` together with `@mastra/playground-ui`.
