---
'@mastra/libsql': patch
---

Knowledge link repairs on LibSQL page through many linking timeline items faster: each lookup now reads about one page of matches instead of every match after the cursor (50,000 matches: 10.5s → 3.4–4.0s).
