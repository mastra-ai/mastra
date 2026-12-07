---
'@mastra/pg': patch
---

Fixed repeated PostgreSQL reads when an importer places sequence items before or after an existing item and some writes are refused.
