---
'@mastra/platform': patch
---

Fixed several `MastraPlatform` and `MastraProject` edge cases:

- `agent.update()` no longer leaves you unsure whether a change was published. When the update is published but reloading the agent's tools fails, it throws a `MastraPlatformError` holding the published agent, and the new `agent.refreshTools()` retries the reload without publishing again. Overlapping updates keep the newest tools.

  ```ts
  import { MastraPlatformError } from '@mastra/platform';

  try {
    await agent.update({ instructions: 'Answer billing and refund questions.' });
  } catch (error) {
    // The change is published; only reloading its tools failed. Retry that alone.
    if (error instanceof MastraPlatformError && error.body) await agent.refreshTools();
    else throw error;
  }
  ```

- When `createAgent()` creates the agent but can't read it back, the error now holds the new agent's ID.
- `getProject(id)` keeps the organization and API URL the client resolved, even if the environment variables change later.
- `waitUntilReady()` now gives up at its deadline even when a status check hangs.
- A project's memory client always uses that project's credentials, `getSandbox('')` is refused, and an unsupported `SANDBOX_PROVIDER` value no longer breaks project services.
- `dataset.listItems({ version, orderBy })` keeps the order asked for, and `datasets.list({ filters: { targetIds: [] } })` filters nothing out, as in core.
- `gateway.updateKey(keyId, { expectedRevision: '' })` sends the empty revision instead of the current one.
- `PlatformDataset`'s `startExperiment`, `startExperimentAsync`, and `runExperimentItem` accept the same arguments as `Dataset`'s, so calls type-check before they throw.
- A managed agent run that fails now rejects with the run's error even when your `onError` throws, and its failure is logged to the agent's logger (as with a local agent) instead of a separate console logger.
