---
'@mastra/pg': patch
'@mastra/libsql': patch
---

Fixed Knowledge writes whose text contains a NUL character. LibSQL saved the text without everything after that character, and PostgreSQL failed with a database error that didn't name the field. Both now refuse a page, note or scope with an error that names the field, and save nothing. PostgreSQL also names the field for timeline and list items.
