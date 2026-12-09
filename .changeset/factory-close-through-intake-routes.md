---
'@mastra/factory': minor
---

A card now moves when its source closes, or its pull request merges or closes, only where the project's intake routes send it. Integrations no longer move cards on their own, and a card no route takes stays where it is.

**What changed**

- GitHub, GitLab, Linear, Jira, incident.io, Vanta and Dependabot close handlers no longer move the card. The close reaches the routes as a `work_item.closed` event with its reason, and merges and closes as `pull_request.merged` and `pull_request.closed`.
- Work's default routes keep the same moves: completed closes and merges go to Done, and canceled closes go to Canceled. A pull request card whose pull request closes unmerged goes to Canceled, and an issue card whose working pull request closes unmerged goes back to Intake.
- The board option `sourceClosed` is removed. A board that still declares it fails to load, with a message to add a route instead.
- Event rule contexts no longer carry `boardClosure`, and `pullRequestLoop` no longer carries `completed` and `canceled`.

**Migrating a board that declared `sourceClosed`**

Before:

```ts
defineBoard({
  id: 'release',
  sourceClosed: { completed: 'shipped', canceled: 'dropped' },
  // ...
});
```

After, remove `sourceClosed` from the board declaration, then add these intake routes on the board's **Routing** page, or send each one in its own `POST /web/factory/projects/:id/intake-routes` request:

```ts
[
  {
    name: 'Closed issues ship',
    on: ['work_item.closed'],
    when: { operator: 'AND', conditions: [{ field: 'event.reason', operator: 'equals', value: 'completed' }] },
    target: { boardKey: 'release', phaseKey: 'shipped' },
  },
  {
    name: 'Canceled issues drop',
    on: ['work_item.closed'],
    when: { operator: 'AND', conditions: [{ field: 'event.reason', operator: 'equals', value: 'canceled' }] },
    target: { boardKey: 'release', phaseKey: 'dropped' },
  },
  {
    name: 'Merged pull requests ship',
    on: ['pull_request.merged'],
    target: { boardKey: 'release', phaseKey: 'shipped' },
  },
  {
    name: 'Closed pull requests drop',
    on: ['pull_request.closed'],
    when: { operator: 'AND', conditions: [{ field: 'source.kind', operator: 'equals', value: 'pull_request' }] },
    target: { boardKey: 'release', phaseKey: 'dropped' },
  },
  {
    name: 'Issues whose pull request closed go back to the first phase',
    on: ['pull_request.closed'],
    when: {
      operator: 'AND',
      conditions: [
        { field: 'source.kind', operator: 'not_equals', value: 'pull_request' },
        { field: 'pullRequest.working', operator: 'equals', value: true },
      ],
    },
    target: { boardKey: 'release', phaseKey: 'backlog' },
  },
];
```

Replace `backlog` with your board's first phase.
