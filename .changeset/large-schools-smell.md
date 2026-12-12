---
'@mastra/memory': minor
---

Added temporal gap helpers to `@mastra/memory/processors`, so hosts that drive Observational Memory themselves can write the same time-gap reminders. `formatTemporalTimestamp` now takes an optional time zone.

```ts
import { formatTemporalGap, formatTemporalTimestamp } from '@mastra/memory/processors';

formatTemporalGap(2 * 60 * 60 * 1000); // '2 hours later'
formatTemporalTimestamp(new Date(), 'America/Sao_Paulo'); // '01/15/2025, 7:00 AM GMT-3'
```
