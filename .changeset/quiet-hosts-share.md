---
'@mastra/memory': minor
---

Added exports for integrations that run Observational Memory outside a Mastra agent. Existing APIs behave as before, except for the temporal gap fix below.

**From `@mastra/memory`**

- `recallTool`: creates the `recall` tool for hosts that register tools themselves. Pass the `Memory` instance as `memory`, and the thread as `agent.threadId` and `agent.resourceId`, in the tool's execution context. Its defaults differ from an agent's: `retrievalScope` is `'thread'` and `searchEnabled` is `true`. To match an agent with `retrieval: true`, pass `retrievalScope: 'resource'` and `searchEnabled: false`.
- `RecallMemory`: the type of the `memory` the tool reads.

**From `@mastra/memory/processors`**

- `getTemporalGapReminder` and its `TemporalGapReminder` result type: the reminder Observational Memory shows before a message that follows a pause of 10 minutes or more, with an optional time zone.
- `isTransientLLMError`: classifies a model failure as transient. Observational Memory's retry uses it together with other checks, such as stopping on an exhausted account.

`getMessagePartTimestamp`, `isTemporalGapMarker`, `remapObservationalMemoryRecord` and `ObservationalMemory.setPendingMessageTokens` are internal exports used by `@mastra/opencode`. They're marked `@internal` and may change without notice.

Temporal gap markers no longer insert a reminder such as "NaN years later" when a message's time isn't a valid date.

```ts
import { getTemporalGapReminder } from '@mastra/memory/processors';

const reminder = getTemporalGapReminder(previousMessage, userMessage, 'America/Sao_Paulo');
reminder?.attributes.gapText; // '2 hours later'
```
