---
'@mastra/factory': patch
---

Factory review verdicts on GitHub now go through the review tool, which checks them against the review template before anything is posted. Any body that opens with a verdict line must match the template — verdict line, reviewed head, one-sentence summary, findings table (or "No findings."), Review notes block and session footer — or it is rejected with what is missing. Comments that don't open with a verdict line are not checked. The tool also keeps one verdict per pull request: it edits the earlier Factory verdict when GitHub allows it, posts a new review when the verdict flips or a person needs to be notified, and falls back to a comment with a visible misconfiguration warning when the review identity authored the pull request.
