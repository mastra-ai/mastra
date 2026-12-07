---
'@mastra/libsql': patch
---

Refuse sequence item text containing NUL before libSQL can truncate it, including search text derived from link titles and property values. Report-mode batches retain valid siblings, and throw-mode batches roll back. The writer checks every bound string as a final guard against truncation.
