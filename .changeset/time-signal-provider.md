---
'@mastra/core': minor
---

Added `TimeSignalProvider`, which keeps the current time in an agent's context as a `<current-time>` state signal. The model knows the time without a tool call, to the precision you choose.

```ts
import { TimeSignalProvider } from '@mastra/core/signals';

const agent = new Agent({
  // ...
  memory,
  signals: [new TimeSignalProvider({ timeZones: ['UTC', 'America/New_York'] })],
});
```

The clock is read at each model step. The model gets one full `<current-time>` snapshot with one line per zone, then a short `<current-time-update>` delta each time the interval (15 minutes by default) moves on in any zone:

```xml
<current-time>
UTC: Tuesday, November 24, 2026 at 8:15 AM UTC
America/New_York: Tuesday, November 24, 2026 at 3:15 AM EST
</current-time>
<current-time-update changed="time">
UTC: 8:30 AM UTC
America/New_York: 3:30 AM EST
</current-time-update>
```

A zone whose local date rolls over shows its full date in that delta. When the snapshot leaves the context, a fresh snapshot is appended and later deltas build on it. Intervals align to wall-clock boundaries by default. No timers run and idle threads are never woken. Each update stays in the context. A long run at `'minute'` that takes a step every minute carries one short delta per minute, however many zones it reports. A run that takes fewer steps carries fewer deltas. Requires agent memory. An agent takes one `TimeSignalProvider`; pass every zone in `timeZones`.
