---
'@mastra/inngest': patch
---

`@mastra/inngest` now requires `@mastra/core >=1.90.0-alpha.17 <2.0.0-0`. It imports durable-run helpers from `@mastra/core/agent/durable` that this release adds to core. The previous range also accepted earlier core releases, up to `1.90.0-alpha.16`, which do not export them, so `@mastra/inngest` failed to load against them. Upgrade `@mastra/core` together with `@mastra/inngest`, to `1.90.0-alpha.17` or newer, or to `1.90.0` once it ships.
