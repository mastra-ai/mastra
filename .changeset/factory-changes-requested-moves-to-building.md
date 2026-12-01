---
'@mastra/factory': patch
---

A "changes requested" review on a Factory pull request now moves its card from Review back to Building, carrying the review to the builder. The correction runs as a normal build pass that hands the card back to Review when the fix is pushed, instead of the card sitting in Review while the builder only gets a message. Cards not resting in Review keep the old behavior: the builder is woken with the review.
