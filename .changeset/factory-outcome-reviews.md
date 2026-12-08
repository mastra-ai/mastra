---
'@mastra/factory': minor
---

Factory reviews now end with a board outcome, so any board can have review, self-review and pull request review phases with its own keys.

**What changed**

- `factory_record_review_verdict` and `factory_review_source` are removed. A review run ends with `factory_report_outcome` and an outcome its phase declares. Work's Review declares `approve` (the card stays) and `request-changes` (an issue card goes back to Building).
- A phase's `tools` now grants `source_control_create_change_request`, the only restricted tool. Once a phase of a board grants it, sessions open change requests only from cards in a granting phase; a board that grants it nowhere leaves it to every phase. A card that already has a change request, a pull request's own card and a change request on another repository aren't restricted. Boards stored in a project are migrated when they load: review phases get the outcomes their old tools gave them, a self-review phase grants the change request tool and ends with `factory_self_review`, an exit tool with no `approved` gets the outcome it used to default to written down, and the retired tool names are dropped. A board defined in code that still grants a retired tool fails to load; update it as below.
- Every reported outcome is recorded on the card with the commit it was reported at and a count per phase and outcome. A person moving the card resets the counts.
- `factory_report_outcome` takes a full `headSha` and optional Markdown `details`, which the next phase's session reads. A review-context phase must name the head it reviewed when the card has a change request, so a push during a review is never counted as reviewed; an exit tool's review result that names no head records none, so the review runs again. Other phases fall back to the change request's synced head.
- An outcome may keep the card in its own phase.
- An exit tool now ends its phase with a result: a call that **names an outcome** (`exitOutcome`) reports it when the phase declares it, an **approved** call (the tool succeeded) reports the outcome `exitTool.approved` names (left unset, the session reports the outcome itself once the call was approved), a **refused** one (a person declined it, or the tool refused, such as a rejected plan) reports `exitTool.refused`, or keeps the card in the phase when it's unset, and a call that throws, or returns `isError` or an `error`, reports nothing. Only a call made on the card's current visit to the phase ends it, so a session's earlier rounds never end a later one. `factory_report_outcome` refuses both outcomes, and a run that ends before the exit tool ended the phase gets one more run naming it before the card needs attention.
- `source_control_create_change_request` takes an optional full `headSha`: when the pushed branch is at another commit, the change request it opened is closed and the call fails. `factory_self_review` passes the head it approved.
- Hosts that run phases themselves can wire `factory_self_review`'s approval with `openChangeRequestWith(tools.source_control_create_change_request)` (passed to `createFactoryOutcomeTools` as `openChangeRequest`) and read exit tool calls with `readExitResult`; `exitOutcome`, `exitApproved` and `exitRefused` build the results a custom exit tool returns.
- New `factory_self_review` exit tool for self-review phases: it reports the outcome it names, with the findings. Given a change request, it first asks for approval (unless the phase approves on its own) and opens it; this is the only way such a phase opens one, and a declined approval is an error that reports nothing.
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
  exitTool: { id: 'factory_self_review', autoApprove: true },
  outcomes: [
    { key: 'approve', label: 'Approved', to: 'check' },
    { key: 'request-changes', label: 'Changes requested', to: 'build' },
    { key: 'park', label: 'Needs a person', to: 'inbox' },
  ],
  nextPhases: ['build', 'inbox', 'pr'],
},
```

A board defined in code no longer gets an `approved` outcome picked for its exit tool. Name it, or the session reports the outcome with `factory_report_outcome` once the call is approved (stored boards get the old pick written down when they load):

```typescript
// Before: an approved plan moved the card to Build without saying so
exitTool: { id: 'submit_plan', autoApprove: true },
// After
exitTool: { id: 'submit_plan', approved: 'build', autoApprove: true },
```
