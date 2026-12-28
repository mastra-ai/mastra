---
'@mastra/factory': minor
---

Factory reviews on GitHub now show the verdict and the merge risk at a glance. A heading and a small animated drawing say **Approved** or **Changes requested**. Five lines below them show how risky the change is to merge, from minimal to critical. The two are separate: an approved change can still be risky to merge.

The reviewer rates the change itself, from 1 (critical) to 5 (minimal), and passes the rating to `source_control_review_change_request` as `mergeRisk`. The tool refuses a verdict without one.

```ts
source_control_review_change_request({
  changeRequestId: 42,
  event: 'approve',
  body: '## Verdict: approve\nReviewed head: <full sha>\n\nSafe to merge.',
  mergeRisk: { level: 4, reason: 'A local bug fix with a regression test.' },
});
```

- **Reading a review from a script or an agent:** the verdict, the reviewed head and the merge risk are hidden lines at the top of the review, starting with `<!-- Verdict: approve -->`. Older reviews, and reviews that a phase publishes with `gh`, still open with a visible `## Verdict:` line, so accept both.
- **GitLab:** the review keeps its text form and gets one more line with the merge risk. When GitLab records an approval but not its comment, the call now fails and can be repeated: the approval stays and only the comment is posted.
- **Your own host:** set `FACTORY_REVIEW_ASSETS_BASE_URL` to serve the pictures yourself.
