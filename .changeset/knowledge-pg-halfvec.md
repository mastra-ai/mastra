---
'@mastra/pg': patch
---

Knowledge uses halfvec for PgVector indexes with 2,001 to 4,000 dimensions. Half precision requires pgvector 0.7.0 or later. A full backfill checks the embedding size with a short probe before processing pages.
