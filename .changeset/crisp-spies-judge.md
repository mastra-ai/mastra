---
'@mastra/code-sdk': patch
---

`@mastra/code-sdk` now requires `@mastra/core >=1.87.0-alpha.16 <2.0.0-0`. It imports the account-switch message part from `@mastra/core/llm/reasoning`, which this release adds to core. The previous range also accepted `1.87.0-alpha.12` through `1.87.0-alpha.15`, which do not export it, so the SDK failed to load against them.

Upgrade `@mastra/core` together with `@mastra/code-sdk`, to `1.87.0-alpha.16` or newer, or to `1.87.0` once it ships.
