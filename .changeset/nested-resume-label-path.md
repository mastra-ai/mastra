---
'@mastra/core': patch
---

On the default and evented engines, resume labels of steps suspended inside a nested workflow now carry a `path` field pointing at the suspended step, e.g. `{ stepId: 'review', path: ['review', 'approve-b'] }`. Resuming with a label's `path` now resumes exactly that step; previously the label named only the nested workflow, so resuming by its `stepId` failed the whole run when two of the workflow's steps were suspended. `stepId` is unchanged.

```ts
const label = reader.getResumeLabel('approve-b');
await run.resume({ step: label?.path ?? label?.stepId, resumeData: { approved: true } });
```

Resuming by a nested workflow's step ID, or without naming a step, while it has several suspended steps (at any nesting depth) now throws a `WORKFLOW_RESUME_AMBIGUOUS_NESTED_STEP` error before execution and leaves the run suspended, instead of failing it. The `resumeLabels` type on workflow results now spells the iteration key `foreachIndex`, matching what the runtime already returned; code that read `forEachIndex` from it should switch to `foreachIndex`. Fixes [#29782](https://github.com/mastra-ai/mastra/issues/29782).
