---
'@mastra/valkey-streams': patch
---

Raised the required @mastra/core version so Valkey Streams no longer installs against a core release that cannot load it.

Installing `@mastra/valkey-streams` with `@mastra/core` 1.86.0 failed at startup with `SyntaxError: The requested module '@mastra/core/events' does not provide an export named 'streamTopicIdleTtlMs'`. The package now requires `@mastra/core` `>=1.87.0-0 <2.0.0-0`, the first stable line that exports that helper.
