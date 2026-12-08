---
'@mastra/factory': minor
---

Factory reviews now end with a board outcome, so any board can have review, self-review and pull request review phases with its own keys.

**What changed**

- `factory_record_review_verdict` and `factory_review_source` are removed. A review run ends with `factory_report_outcome` and an outcome its phase declares. Work's Review declares `approve` (the card stays) and `request-changes` (an issue card goes back to Building).
- A phase's `tools` now grants `source_control_create_change_request`, the only restricted tool. Once a phase of a board grants it, sessions open change requests only from cards in a granting phase; a board that grants it nowhere leaves it to every phase. Boards stored in a project are migrated when they load: review phases get the outcomes their old tools gave them, a self-review phase grants the change request tool and ends with it, and the retired tool names are dropped. A board defined in code that still grants a retired tool fails to load; update it as below.
- Every reported outcome is recorded on the card with the commit it was reported at and a count per phase and outcome. A person moving the card resets the counts.
- `factory_report_outcome` takes a full `headSha` and optional Markdown `details`, which the next phase's session reads. A review-context phase must name the head it reviewed when the card has a change request, so a push during a review is never counted as reviewed; other phases fall back to the change request's synced head.
- An outcome may keep the card in its own phase.
- `exitTool` takes an optional `outcome`: the tool's success reports that outcome, and the tool holds only that outcome's move. Work's self-review approves by opening the change request.
- The `factory-phase` signal names the change request a card is linked to, its author, its repository and the Factory session link.
- The self-review skill now parks the card on its third round of requested changes, counting rounds from the signal.

**Before**

```typescript
check: {
  kind: 'working',
  runner: { skill: 'factory-self-review', context: 'review' },
  tools: ['factory_record_review_verdict'],
  nextPhases: ['build', 'inbox', 'pr'],
},
```

**After**

```typescript
check: {
  kind: 'working',
  runner: { skill: 'factory-self-review', context: 'review' },
  tools: ['source_control_create_change_request'],
  exitTool: { id: 'source_control_create_change_request', outcome: 'approve' },
  outcomes: [
    { key: 'approve', label: 'Approved', to: 'pr' },
    { key: 'request-changes', label: 'Changes requested', to: 'build' },
    { key: 'park', label: 'Needs a person', to: 'inbox' },
  ],
  nextPhases: ['build', 'inbox', 'pr'],
},
```
