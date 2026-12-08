---
'@mastra/core': patch
---

A Knowledge page or timeline item that links one item twice with different id casing, such as `[[Runbook@abc]]` and `[[Runbook@ABC]]`, now keeps both links. Before, the two shared one link row, so the valid one could be dropped. Links stored before this change are re-keyed the next time their page or item is written, or by `knowledge.reindexLinks()`.
