---
'@mastra/memory': patch
---

Fixed a gap where editing a message to a tool-result-only response removed it from semantic recall. Edited messages are now indexed the same way as saved ones, including tool names, arguments and results, and an edit that only changes tool data keeps the message's existing text. Stored messages are not backfilled; they are re-indexed on their next save or edit.
