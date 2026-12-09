---
'@mastra/client-js': minor
---

**Breaking:** `factory.boardCatalog()` returns boards as the server sends them and no longer adds a `flow` object. The `BoardFlow` type is removed. Read the board's phases instead:

```ts
// Before
const review = board.flow?.pullRequestReview;

// After: the first working review phase that keeps the card in it, other than the self-review
// phase (the first review phase granting source_control_create_change_request)
const isReview = (phase: (typeof board.phases)[number]) => phase.kind === 'working' && phase.context === 'review';
const selfReview = board.phases.find(
  phase => isReview(phase) && phase.tools?.includes('source_control_create_change_request'),
)?.id;
const review = board.phases.find(
  phase => isReview(phase) && phase.id !== selfReview && phase.outcomes?.some(outcome => outcome.to === phase.id),
)?.id;
```
