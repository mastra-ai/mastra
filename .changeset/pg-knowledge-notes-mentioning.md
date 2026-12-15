---
'@mastra/pg': patch
---

Faster Knowledge page reads on PostgreSQL: listing the notes that mention a page now starts from that page's mentions instead of checking every note the reader can see, so the read no longer slows down as the knowledge base grows. Results, visibility and paging are unchanged.
