---
"@mastra/core": patch
---

Fixed durable agents restarting a code-mode program from scratch after recovering a run that was interrupted mid tool call. The recovered run streams the interrupted call again, and it was given a new tool-call id as if the model had reused an old one, so anything keyed by the original id (such as a code-mode checkpoint) was no longer found. Calls that have not finished yet now keep their id; only ids of finished calls are treated as taken.
