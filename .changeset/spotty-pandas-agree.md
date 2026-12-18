---
'@mastra/core': minor
---

Added a host dry run that checks deleted Knowledge groups against retention periods and holds. It rejects stale previews without scheduling or deleting content.

Hosts can import `previewRetention`, `recheckRetention` and the `RetentionSnapshot` type from `@mastra/core/storage`.
