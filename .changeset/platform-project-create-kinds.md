---
'@mastra/platform': minor
'@mastra/tui': patch
---

`platform.projects.create()` now creates a project without deploying a server. Pass `agents: true` to also set it up for managed agents and wait until it's ready.

```ts
await platform.projects.create({ name: 'Support Desk', agents: true });
```

The `@mastra/tui` new-project flow now creates a managed agents project.
