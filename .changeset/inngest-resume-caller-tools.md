---
'@mastra/inngest': patch
---

Fixed an Inngest durable agent approval running with the starting caller's tools when it resumes in the same process. On a warm resume, Inngest rebuilds the paused call's tools for the resuming caller and drops tools only the starting caller had. If that rebuild fails, Inngest rejects the warm resume before claiming the suspension, leaving the run waiting for approval.

If you previously called `agent.resume(runId, { approved: true }, { toolCallId })` for a tool supplied at call time, pass the approving caller's toolset again on a warm resume:

```ts
await agent.resume(runId, { approved: true }, { toolCallId, toolsets: approverToolsets });
```
