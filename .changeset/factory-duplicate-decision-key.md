---
'@mastra/factory': patch
---

Fixed a GitHub event whose rule returns an idempotency key an earlier event already used stalling that repository's event polling. The decision already queued under that key is kept and the event commits.
