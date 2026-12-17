---
'@mastra/core': patch
---

Fixed a call's `actor` inheriting fields from the agent's default actor on regular agents. An `actor` passed to `generate()`, `stream()`, `resumeGenerate()` or `resumeStream()` now replaces the `defaultOptions` actor whole, as it already did on durable agents. Before, a narrower call actor picked up the default's `propagate: true` and its other `scope` keys, so the run was authorized and ran with more access than the call asked for.
