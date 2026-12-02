---
'@mastra/code-sdk': patch
'@mastra/playground-ui': patch
---

`@mastra/code-sdk` and `@mastra/playground-ui` now require `@mastra/core >=1.87.0-alpha.21 <2.0.0-0`. Both import the account-switch part from `@mastra/core/llm/reasoning`, which core adds in this release. Core `1.87.0-alpha.20` and older do not export it, so an app that upgraded only one of these packages failed to load instead of getting a peer warning.

Upgrade `@mastra/core` together with them, to `1.87.0-alpha.21` or newer, or to `1.87.0` once it ships.
