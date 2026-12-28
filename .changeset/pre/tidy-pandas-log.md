---
'@mastra/isolated-vm': patch
---

Fixed console output logged after an `await` sometimes missing from the Code Mode result. Log lines are now forwarded to the host synchronously so they are included in the result.

Related to #33827.
