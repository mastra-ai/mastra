---
'@mastra/core': minor
---

Evented agents now store new runs in workflow storage version 2 by default. Version 2 writes only what changed at each step, so an evented run publishes far fewer bytes. For one tool call followed by text, the `workflows` topic carried about 1.7 MB on version 1 and about 230 KB on version 2 (#30236).

This applies to `new Agent({ durable: { executionEngine: 'evented' } })`, to agents that get the evented engine from `Mastra`'s `durable` default, and to `createEventedAgent`. Agents on the default engine still store new runs as version 1. Runs keep the version they were created with, so suspended version 1 runs resume as before. On a storage adapter without version 2 support, new runs are stored as version 1 without a warning. A warning is only logged when you set `storageVersion: 2` yourself.

`createDurableAgent` and `createEventedAgent` now also take `storageVersion` from `Mastra`'s `durable` option when they don't set their own, as native agents already did.

**Upgrade every process first.** Every process that shares the storage must run `@mastra/core` 1.84.0 or later, the first release that can run evented agents on storage version 2 (#29370). Older processes can't continue version 2 runs, so a rolling deploy from an older version, or a rollback below 1.84.0, can leave runs that their workers can't finish. Keep `storageVersion: 1` until every process is upgraded:

```ts
const agent = new Agent({
  id: 'writer',
  name: 'Writer',
  instructions: 'You write articles.',
  model: 'openai/gpt-6.2-sol',
  durable: { executionEngine: 'evented', storageVersion: 1 },
});

// Or for every agent that doesn't set its own:
const mastra = new Mastra({ durable: { storageVersion: 1 } });
```

Deprecated `createDurableAgent` and `createEventedAgent`. Set `durable.executionEngine` on the agent instead. The `durable` option takes the same `pubsub`, `cache`, `maxSteps`, `cleanupTimeoutMs`, `shouldCache`, `shouldPersistSnapshot` and `storageVersion` settings.

```ts
// Before
const durableAgent = createDurableAgent({ agent, maxSteps: 10 });
const eventedAgent = createEventedAgent({ agent });

// After
const durableAgent = new Agent({ ...config, durable: { executionEngine: 'default', maxSteps: 10 } });
const eventedAgent = new Agent({ ...config, durable: { executionEngine: 'evented' } });
```

`stream()` on the agent returns the model output itself, so read `stream.text` where the wrapper gave you `result.output.text`.
