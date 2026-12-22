---
'@mastra/factory': minor
'@mastra/playground-ui': patch
---

Added a way for a card to wait on its child cards. A resting phase can now name `resumeOnChild`, a working phase its cards return to when one of their child cards finishes:

```ts
waiting: { name: 'Waiting', kind: 'resting', nextPhases: ['plan', 'done'], resumeOnChild: 'plan' }
```

Children that finish while the parent is still working are not lost: the parent resumes as soon as it reaches the waiting phase.

Agents can link cards themselves with the new `parentWorkItem` input on `factory_create_work_item` and `factory_update_work_item`. An agent can give one parent at most 25 children.

`factory_inspect_work_item` now shows what each phase of a card reported, and a short version of what each child card reported, so a resumed parent can act on the results.
