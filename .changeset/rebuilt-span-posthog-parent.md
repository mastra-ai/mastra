---
'@mastra/posthog': patch
---

Fixed spans created under a root span rebuilt from another process pointing `$ai_parent_id` at a span id no PostHog event carries. They now nest under the trace like children of a root started in the same process.
