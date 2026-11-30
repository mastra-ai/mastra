---
'@mastra/connect': minor
---

Added `connectEventFieldTypes(provider)`, which lists the event types of a provider that have built-in filterable fields. Use it to offer an agent the event types it can filter by payload field. Connect can still deliver other event types, such as those of custom providers, which this list leaves out.

```typescript
import { connectEventFieldTypes, connectEventFields } from '@mastra/connect';

for (const eventType of connectEventFieldTypes('github')) {
  console.log(eventType, connectEventFields('github', eventType));
}
```
