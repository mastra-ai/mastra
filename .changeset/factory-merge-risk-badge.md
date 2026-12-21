---
'@mastra/factory': minor
---

Factory reviews now show a merge-risk badge from 1 to 5 under the verdict, like a review score: higher is safer (5 Minimal, 4 Low, 3 Moderate, 2 High, 1 Critical).

The reviewer rates the change itself, not its findings, and passes the rating to `source_control_review_change_request` as `mergeRisk`. Every verdict needs one, so a review cannot skip it. On GitHub the badge sits under the verdict, and the `Reviewed head:` line moves to a small right-aligned note at the end of the review. The reviewer still writes it as line 2, where Factory checks it, and never writes the badge or its image links.

```ts
source_control_review_change_request({
  changeRequestId: 42,
  event: 'approve',
  body,
  mergeRisk: { level: 4, reason: 'A local bug fix with a regression test.' },
});
```

On GitHub the badge is an image with a light and a dark version, followed by the reason. On GitLab it is one line of text, such as **Merge risk: Low (4/5).** followed by the reason. Set `FACTORY_MERGE_RISK_BADGE_BASE_URL` to serve the badge images from your own host; it must hold `merge-risk-<level>-light.png` and `merge-risk-<level>-dark.png` for each level.
