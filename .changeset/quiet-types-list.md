---
'@mastra/connect': minor
---

Renamed `connectEventFields()` to `eventFields()`, and added `eventTypes(provider)`, which lists the event types of a provider that have built-in filterable fields. Use it to offer an agent the event types it can filter by payload field. Connect can still deliver other event types, such as those of custom providers, which this list leaves out.

```typescript
import { eventTypes, eventFields } from '@mastra/connect';

for (const eventType of eventTypes('github')) {
  console.log(eventType, eventFields('github', eventType));
}
```
