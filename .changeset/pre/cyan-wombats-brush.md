---
"@mastra/platform": patch
---

Fixed datasets storage failing on large projects. Reading every row (`perPage: false` lists and `getItemsByVersion`) now fetches 500 rows per request, so running and comparing experiments works on large datasets.
