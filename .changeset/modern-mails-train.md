---
'@mastra/factory': minor
---

A board phase can now run on one of your app's agents. Declare the agents your app runs in `MastraFactory({ agents })`, then name one in a phase's `runner.agentId`. Before, `defineBoard()` threw for any agent other than `code-agent`.

```ts
const factory = new MastraFactory({
  ...config,
  agents: [{ id: 'support-agent', name: 'Support' }],
});

await factory.upsertBoard(
  {
    key: 'support',
    name: 'Support',
    phases: [
      { key: 'inbox', name: 'Inbox', kind: 'resting', nextPhases: ['answering'] },
      {
        key: 'answering',
        name: 'Answering',
        kind: 'working',
        runner: { agentId: 'support-agent', goal: { objective: 'Answer the customer.' } },
        nextPhases: ['answered'],
      },
      { key: 'answered', name: 'Answered', kind: 'terminal' },
    ],
  },
  { projects: 'all' },
);
```

Factory queues that phase's run as an `invokeSkill` decision that carries the `agentId`, and leaves it for your app. Its own dispatcher only runs `code-agent` phases, so it never starts the run on its code agent, and it never fails or drops it either. Your app claims the run with `WorkItemsStorage.claimDeferredDecisions()` and a `decisionFilter` on its agent id, then settles it with `completeDeferredDecision()` or `failDeferredDecision()`.

A phase on one of your agents needs no skill. Without one, the run is a plain prompt built from the card and the runner's `instructions`, and it keeps the phase's `goal`.

A stored board that names an agent missing from `agents` is refused with `422 unknown_agent`. A code board that names one still loads, with the problem listed in the catalog. `GET /web/factory/projects/:id/boards` now answers `agents`, the agents a phase may name, and the `agentId` of each working phase.

Boards that name no agent, or `code-agent`, work as before.
