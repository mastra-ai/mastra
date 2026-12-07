---
'@mastra/pg': patch
'@mastra/libsql': patch
---

Knowledge tree and graph reads no longer count every item of each timeline on the page. Each sequence stores a count of its live, unstamped items, kept by database triggers in the same transaction as the item write; a summary adds only the stamped items the reader can see. Existing databases get the count on their next `init()`.
