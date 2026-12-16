---
'@mastra/factory': patch
---

Fixed slow Factory audit history reads filtered by action or actor on PostgreSQL. Project activity, the audit events tool and action-filtered event polling now read matching events from an index instead of scanning the whole project or organization history. Existing databases get the new indexes the next time Factory starts. Fixes #32278.
