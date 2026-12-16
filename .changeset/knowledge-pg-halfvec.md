---
'@mastra/pg': patch
---

Knowledge uses halfvec for PgVector indexes with 2,001 to 4,000 dimensions. A full backfill checks the embedding size with a short probe before processing pages.
