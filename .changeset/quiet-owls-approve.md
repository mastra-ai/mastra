---
'@mastra/core': patch
---

Fixed an approved tool call running with the starting caller's tools when a different caller resumes the run. Durable, evented, and Inngest agents now run the approved call with tools built for the resuming caller, on the same server, on another server or worker, and after crash recovery. A plain `Agent` resume does the same. If the resuming caller's tools do not include the pending tool, the call fails with a tool error instead of running as the starting caller.

For a toolset supplied at call time, pass it again when approving in the same process. If the approving caller doesn't have the tool, the pending call now fails instead of using the starter's tool.

```ts
// Before: the approval could reuse the starter's call-time tools.
await agent.approveToolCall({ runId, toolCallId });

// After: pass the toolsets available to the approving caller.
await agent.approveToolCall({ runId, toolCallId, toolsets: approverToolsets });
```

`RunRegistryEntry.requestTools` is deprecated but remains populated for older adapters. Core no longer uses it to select tools during resume.
