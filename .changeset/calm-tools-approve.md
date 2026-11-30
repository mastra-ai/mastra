---
'@mastra/core': minor
---

Added a configurable default tool-approval policy for AgentController sessions. Set `defaultToolApprovalPolicy` to choose whether tools without a more specific Session policy are allowed, denied, or sent for approval.

```typescript
const controller = new AgentController({
  id: 'assistant-controller',
  agent,
  defaultToolApprovalPolicy: 'allow',
  modes,
})
```

A default of `allow` runs tools without pausing unless the tool declares that the call requires approval through `requireApproval` or `needsApprovalFn`. Tool and category policies or grants remain more specific and can approve or deny those calls. The default remains `ask`.
