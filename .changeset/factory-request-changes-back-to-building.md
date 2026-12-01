---
'@mastra/factory': patch
---

When changes are requested on a card's pull request, by Factory's reviewer or by a person, the card now goes back from Review to Building instead of staying in Review while the builder is woken in place. The build pass addresses the review, pushes to the same branch and hands the card back to Review, which reviews the new head again on its own. The move waits until no run is in flight on the card, so a review underway still records its verdict first, and the build pass then gets both its findings and the person's. A reviewer that approves after first requesting changes in the same pass keeps the card in Review.
