---
'@mastra/factory': minor
---

Added authenticated GitLab branch repair to Factory sessions. Agents can fetch both sides of a merge request, resolve conflicts locally, and publish rewritten history only if the remote branch is unchanged. Interactive rewrites require one-time approval. To authorize a worker, include `source_control_rewrite_branch` in the building phase’s `tools` list.

```ts
const building = {
  name: 'Building',
  kind: 'working',
  runner: { context: 'work' },
  tools: ['source_control_rewrite_branch'],
  nextPhases: ['review'],
} as const;
```
