---
'@mastra/factory': patch
---

Fixed pull request reviews showing "Review finished" with no verdict after the server running them was lost. Factory now runs such a review again, and only reports it finished once a verdict for the pull request's current commit is recorded.
