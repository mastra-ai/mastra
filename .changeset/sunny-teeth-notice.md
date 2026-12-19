---
'@mastra/core': minor
---

Added support for resuming Knowledge erasure and signing receipts after deletion is verified. Erasure remains disabled by default.

Trusted hosts can import `Erasure`, `createPurgeManifest` for vector cleanup, and the `PurgeHost` and `PurgeEvent` types from `@mastra/core/knowledge`.
