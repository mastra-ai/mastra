---
'@mastra/factory': patch
---

Factory review verdicts on GitHub now go through the review tool, which checks them against the review template before anything is posted. A verdict that is missing the verdict line, reviewed head, findings table, Review notes block or session footer is rejected with what is missing. The tool also keeps one verdict per pull request: it edits the earlier Factory verdict when GitHub allows it, posts a new review when the verdict flips or a person needs to be notified, and falls back to a comment with a visible misconfiguration warning when the review identity authored the pull request.
