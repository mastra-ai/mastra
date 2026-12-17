---
'@mastra/valkey-streams': patch
---

Fixed lost events when the Valkey connection drops, Valkey is slow to answer, or Valkey restarts and reloads its dataset.

- A publish on a connected pubsub that fails because the connection dropped or Valkey is loading now retries for up to two minutes instead of failing on the first attempt. If Valkey wrote the event but the connection dropped before the reply, the retry appends it again, so subscribers can receive a duplicate delivery with the same event id.
- A publish no longer fails when Valkey takes longer than 250 ms to answer. It now waits for the reply for the retry budget or two minutes, whichever is longer. Set `valkeyOptions.requestTimeout` to choose your own limit; a publish that times out is not retried, because Valkey may still write it.

Use the new `publishRetryBudgetMs` option to change how long a publish keeps retrying. `0` makes one attempt and never retries. When the budget runs out, `publish` rejects with the last error, or with `PublishRetryBudgetExhaustedError` when an attempt was still pending:

```ts
import { ValkeyStreamsPubSub, PublishRetryBudgetExhaustedError } from '@mastra/valkey-streams';

const pubsub = new ValkeyStreamsPubSub({
  url: process.env.VALKEY_URL,
  publishRetryBudgetMs: 30_000,
});
```

Also fixed:

- A pubsub whose first connection attempt failed stayed broken until the process restarted. It now connects again on the next call.
- While Valkey is loading its dataset, the lease provider reports that Valkey is refusing every client, so evented agent runs wait for it instead of treating their thread lease as lost.
