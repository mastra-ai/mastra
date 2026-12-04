---
'@mastra/playground-ui': patch
---

`@mastra/playground-ui` now requires `@mastra/core >=1.87.0-alpha.21 <2.0.0-0`. The Factory session view reads the account-switch notice from `@mastra/core/llm/reasoning`, which core adds in this release. The previous range also accepted releases that do not export it, so an app that upgraded only `@mastra/playground-ui` failed to build with a missing-export error instead of getting a peer warning.

Upgrade `@mastra/core` together with `@mastra/playground-ui`, to `1.87.0-alpha.21` or newer, or to `1.87.0` once it ships.
