---
'@mastra/core': patch
---

Skip token-count saves of unfinished tool calls in recalled history when a turn pauses or finishes. This keeps those saves from overwriting a newer result. For previously saved replies marked for another write, check the stored call before writing approval metadata. The check and write are not atomic.

When a turn adds its own reply or client tool result to a recalled message, merge newer stored tool outcomes before saving. Rotating a reply ID no longer marks an unrelated recalled reply as new output.
