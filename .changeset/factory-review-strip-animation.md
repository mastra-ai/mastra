---
'@mastra/factory': patch
---

The review-status comment now shows a smaller animation while a review runs: one line of a diff, at the size of GitHub's code text, swept by a green caret. It has a transparent background, so it no longer draws a dark box on GitHub's dark dimmed and high-contrast themes. Factories already deployed keep their ASCII factory, which stays at its old address. A custom `FACTORY_REVIEW_STATUS_GIF_URL` is now displayed 320px wide instead of 360px.
