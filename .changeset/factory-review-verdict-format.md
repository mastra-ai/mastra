---
'@mastra/factory': patch
---

Factory review verdicts on GitHub now go through the review tool, which checks them against the review template before anything is posted. Any body that opens with a verdict line must match the template — verdict line, reviewed head, one-sentence summary, findings table (or "No findings."), Review notes block and session footer — or it is rejected with what is missing. Comments that don't open with a verdict line are not checked. Re-reviews no longer stack identical verdicts: the tool edits the earlier Factory verdict when the verdict is unchanged, and posts a new review (leaving the earlier one in place) when the verdict flips, an approval was for an older commit, or the pull request author needs to be notified of requested changes. It also falls back to a comment with a visible misconfiguration warning when the review identity authored the pull request.
