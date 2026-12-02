---
"@mastra/memory": patch
---

fix(memory): resolve colon-containing message IDs before range detection in recall cursor

`resolveCursorMessage` now checks storage for the cursor as a literal message ID before running `parseRangeFormat`. This fixes recall (`recallMessages`, `recallPart`, `recallAttachmentView`) for message IDs containing colons, such as `thread-history:<threadId>:<platformMessageId>` from channel thread-history backfill, which were previously rejected with a "looks like a range" hint.
