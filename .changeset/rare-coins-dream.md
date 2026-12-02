---
'@mastra/core': patch
---

Fixed evented workflows when the pubsub delivers the same step event twice at the same time:

- A step that bails keeps the output of its first bail, and the run ends once instead of twice.
- A step or loop body with a retry delay no longer fails the run when one copy fails and the other succeeds: the failed attempt is retried as configured.
- A parent resumed by its nested workflow's step id no longer fails with "No suspended step found in nested workflow" when its resume is delivered twice.
