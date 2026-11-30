---
'@mastra/playground-ui': patch
---

`@mastra/playground-ui` now requires `@mastra/core >=1.87.0-alpha.12 <2.0.0-0`. The Factory session view imports `@mastra/core/llm/reasoning`, which this release adds to core. The previous range also accepted `1.87.0-alpha.0` through `1.87.0-alpha.11`, none of which export it, so an app that upgraded only `@mastra/playground-ui` failed to build with a missing-export error instead of getting a peer warning.

Upgrade `@mastra/core` together with `@mastra/playground-ui`, to `1.87.0-alpha.12` or newer, or to `1.87.0` once it ships.
