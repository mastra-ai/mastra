---
'@mastra/factory': patch
---

Fixed pull requests Factory opened from a card landing on a new card in Intake instead of on the card that wrote them. This happened for cards created by hand or from a Slack thread, and for cards filed from a Dependabot alert. The pull request now joins its card, which moves on to pull request review and keeps its own title and source. Pull requests from anyone else are filed as before.
