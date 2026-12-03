---
'@mastra/code-sdk': patch
---

`@mastra/code-sdk` now requires `@mastra/core >=1.87.0-alpha.21 <2.0.0-0`. It imports the account-switch part from `@mastra/core/llm/reasoning`, which core adds in this release. Core `1.87.0-alpha.20` and older do not export it, so an app that upgraded only `@mastra/code-sdk` failed to load instead of getting a peer warning.

Upgrade `@mastra/core` together with it, to `1.87.0-alpha.21` or newer, or to `1.87.0` once it ships.
