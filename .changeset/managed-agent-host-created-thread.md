---
'@mastra/playground-ui': minor
---

`ManagedAgentSessionProvider` takes `createThread` on a new-session draft, for hosts whose server creates the thread and picks its resource. The first message goes to the thread and resource it returns, and runs on the model the host saved on that thread unless one was picked on the draft. Stopping that run and answering its tool calls act on the same thread. If the first message fails, sending again reuses the same thread instead of creating another. Without `createThread`, a draft still creates its thread on `resourceId` as before. The `ManagedAgentThread` and `ManagedAgentThreadSource` types are exported.

```tsx
<ManagedAgentSessionProvider
  agentId={agentId}
  baseUrl={baseUrl}
  createThread={() => createSession()} // resolves to { id, resourceId }
>
  {children}
</ManagedAgentSessionProvider>
```
