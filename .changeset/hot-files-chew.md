---
'@mastra/playground-ui': minor
---

Added `ToolApprovalCard`, a card for a tool call waiting on a person, and `toolApproval` on `AgentChatFeatures` so a chat host can choose it. The host can rename the decisions (for example Allow and Deny) and offer **Always allow** for the tools it can keep allowed. Chats that don't set `toolApproval` keep the inline Approve and Decline.

```tsx
<AgentChatFeaturesProvider
  value={{
    toolApproval: {
      variant: 'card',
      labels: { approve: 'Allow', decline: 'Deny' },
      alwaysAllow: { canAlwaysAllow: name => askTools.has(name), alwaysAllow: name => saveAsAllowed(name) },
    },
  }}
>
  <AgentChat agentId="support" threadId={threadId} />
</AgentChatFeaturesProvider>
```
