---
'@mastra/code-sdk': minor
---

Added a not-before time for notifications. Put an ISO timestamp under `NOTIFICATION_NOT_BEFORE_METADATA_KEY` in a notification's metadata, and the code agent's delivery policy holds the notification until that time instead of delivering it now. Without the key, or once the time has passed, notifications are delivered as before.

```ts
import { NOTIFICATION_NOT_BEFORE_METADATA_KEY } from '@mastra/code-sdk';

await codeAgent.sendNotificationSignal(
  {
    source: 'my-app',
    kind: 'reminder',
    summary: 'Check the deploy',
    metadata: { [NOTIFICATION_NOT_BEFORE_METADATA_KEY]: new Date(Date.now() + 10 * 60_000).toISOString() },
  },
  { resourceId, threadId },
);
```
