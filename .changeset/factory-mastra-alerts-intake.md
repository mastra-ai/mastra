---
'@mastra/factory': minor
---

Added Mastra Alerts as a Factory intake source. When a Platform alert fires, the Factory files a card, triages it, and opens a fix pull request for review. Nothing is merged automatically.

- **Cards.** A firing rule gets one card. Re-fires and flaps update that card, and its Alert activity panel shows the history. A card closed less than 7 days ago reopens on a re-fire; after that, a new card is filed.
- **Triage.** Binding Mastra Alerts to a project adds an Alert triage phase after Intake on that project's Work board. Alert cards start there on their own and run the bundled `alert-triage` skill. The skill reads the incident's traces and logs with short-lived, region-bound tokens, then posts the cause and the fix to the alert's Slack thread.
- **Routing.** Several projects can share an org's alerts by label, for example `platform-project:<id>` or `severity:warning`. By default only error and critical alerts become cards.
- **Integration hooks.** Integrations can implement the new `beforeWorkItemRun` and `afterWorkItemRun` hooks, and use `boardSetup` to add a phase and an intake route to a project's Work board.

```ts
import type { FactoryIntegration } from '@mastra/factory';

const hooks: Pick<FactoryIntegration, 'beforeWorkItemRun' | 'afterWorkItemRun'> = {
  // Runs just before a card's run starts; `thread` writes settings on the run's memory thread.
  async beforeWorkItemRun({ item, binding, thread }) {
    if (binding.role !== 'triage') return;
    await thread.setSettingOn({ threadId: binding.threadId, key: 'sourceCard', value: item.id });
  },
  // Runs when the card's run ends: done, failed or blocked.
  async afterWorkItemRun({ workItemId, outcome }) {
    if (outcome.status === 'failed') console.warn(`Run for ${workItemId} failed: ${outcome.reason}`);
  },
};

// `ctx.runtime.boardSetup` adds a phase after Intake and a route that sends matching cards to it.
await ctx.runtime?.boardSetup?.addPhase(scope, {
  boardKey: 'work',
  phase: triagePhase,
  after: 'intake',
  reachableFrom: ['intake'],
});
await ctx.runtime?.boardSetup?.addIntakeRoute(scope, triageRoute);
```
