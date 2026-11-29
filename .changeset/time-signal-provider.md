---
'@mastra/core': minor
---

Added `TimeSignalProvider`, which keeps the current time in an agent's context as a `<current-time>` state signal. The model knows the time without a tool call, to the precision you choose.

```ts
import { TimeSignalProvider } from '@mastra/core/signals'

const agent = new Agent({
  // ...
  memory,
  signals: [new TimeSignalProvider({ timeZones: ['UTC', 'America/New_York'] })],
})
```

The clock is read at each model step. The model gets one full `<current-time>` snapshot, then a short `<current-time-update>` delta such as `Now 8:30 AM EST` each time the interval (15 minutes by default) moves on. A delta carries the full date when the day rolls over, When the snapshot leaves the context, a fresh snapshot is appended and later deltas build on it. Intervals align to wall-clock boundaries by default. No timers run and idle threads are never woken. Each update stays in the context, so a long run at `'minute'` carries one short delta per minute it spans. Requires agent memory. Pass the zones in `timeZones` on one provider. Each zone has its own snapshot and deltas.
