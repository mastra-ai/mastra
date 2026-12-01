---
'@mastra/factory': patch
---

When Factory's pull request reviewer requests changes, the card now goes back from Review to Building once the review run ends, instead of staying in Review while the builder is woken in place. The build pass addresses the review, pushes to the same branch and hands the card back to Review, which reviews the new head again on its own. The card moves only after the run ends, so the reviewer still records its verdict first. A person's "Request changes" review still wakes the builder in place.
