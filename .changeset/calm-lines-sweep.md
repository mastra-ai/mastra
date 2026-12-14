---
'@mastra/playground-ui': patch
---

Fixed the loading shimmer on a running tool line in the managed-agents chat. A line such as "Reading docs/refund-policy.md" now lights as one piece of text, with one highlight sweeping across the verb and what it acts on, instead of two separate highlights that made it read as two items. `Shimmer` also keeps sweeping words that animate in or out inside it, and keeps each word in its own colour.
