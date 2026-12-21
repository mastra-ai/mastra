---
'@mastra/core': patch
---

Knowledge page tools now identify these input failures with `MastraError`. Use `error.id` (`code` in JSON) instead of matching message text. The thrown message retains recovery hints. Serialized messages use the ID.

- Missing or unreadable pages, missing notes and section lookup failures: `KNOWLEDGE_PAGE_NOT_FOUND`, `KNOWLEDGE_NOTE_NOT_FOUND`, `KNOWLEDGE_SECTION_NOT_FOUND`, `KNOWLEDGE_SECTION_START_OUT_OF_RANGE`.
- Undeclared write targets and pin audiences: `KNOWLEDGE_UNDECLARED_SCOPE`. Other declaration errors default to `KNOWLEDGE_INVALID_DECLARATION`.
- Non-sequence targets for search, read and sequence writes: `KNOWLEDGE_SEARCH_NOT_SEQUENCE`, `KNOWLEDGE_READ_NOT_SEQUENCE`, `KNOWLEDGE_WRITE_NOT_SEQUENCE`.
- Incompatible page read options, including time filters on position-ordered sequences: `KNOWLEDGE_INCOMPATIBLE_READ_OPTIONS`.
- Missing or malformed activity bounds and reversed or empty time ranges: `KNOWLEDGE_ACTIVITY_BOUND_REQUIRED`, `KNOWLEDGE_ACTIVITY_BOUND_INVALID`, `KNOWLEDGE_ACTIVITY_RANGE_INVALID`.
- Invalid list, activity and read link cursors: `KNOWLEDGE_CURSOR_INVALID`.
