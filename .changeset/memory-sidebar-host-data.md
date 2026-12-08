---
'@mastra/playground-ui': minor
---

The observational memory parts of the memory sidebar no longer load anything themselves. Your app loads the data with the hooks from `@mastra/react/hooks/memory` and passes it in, and places the parts it needs.

**Why:** any app can host these parts, each one shows its own loading, error and empty states, and nothing is passed down through several components.

- Removed `AgentObservationalMemory` and `ObservationalMemoryDisplay`. Compose `ObservationalMemorySection` with `ObservationalMemoryProgress`, `MessagesProgressBar`, `ObservationsProgressBar` and `AnalyzeObservationsButton` instead. `getObservationWindowTokens`, `getObservationalMemorySettings` and `getObservationalMemoryActivity` turn the memory status, configuration and record into their props. Show `ObservationalMemorySkeleton`, `ObservationalMemoryError` or `ObservationalMemoryDisabled` while the data loads, when it fails, or when the agent has observational memory off.
- Removed the `MemoryDetailView` of the memory sidebar. `MemoryStudioPanel` now takes `onClose` and the body to show: `MemoryStudioPanelContent` with the thread's messages and observations, or `MemoryStudioPanelSkeleton` or `MemoryStudioPanelError`. `MemoryDetailPanel` takes the panel as `children`.
- Removed `useMemoryFeatureFlags`. Pass the agent's memory configuration to `getMemoryFeatureFlags` instead.
- Removed the unused `AgentMemoryPanel`.

```tsx
// Before
<MemoryDetailPanel messages={messages} omRecords={records} isLoading={isLoading} onClose={close} />;

// After
import { MemoryDetailPanel } from '@mastra/playground-ui/domains/memory/components/memory-detail-panel';
import { MemoryStudioPanel } from '@mastra/playground-ui/domains/memory/components/memory-studio-panel';
import { MemoryStudioPanelContent } from '@mastra/playground-ui/domains/memory/components/memory-studio-panel-content';
import { MemoryStudioPanelError } from '@mastra/playground-ui/domains/memory/components/memory-studio-panel-error';
import { MemoryStudioPanelSkeleton } from '@mastra/playground-ui/domains/memory/components/memory-studio-panel-skeleton';
import { useMemoryThreadMessages, useObservationalMemory } from '@mastra/react/hooks/memory';

function Analysis({ agentId, threadId }: { agentId: string; threadId: string }) {
  const observations = useObservationalMemory({ agentId, threadId });
  const messages = useMemoryThreadMessages({ threadId, agentId });

  if (observations.isPending || messages.isPending) return <MemoryStudioPanelSkeleton />;
  if (observations.error && !observations.data) return <MemoryStudioPanelError onRetry={observations.refetch} />;
  if (messages.error && !messages.data) return <MemoryStudioPanelError onRetry={messages.refetch} />;
  return <MemoryStudioPanelContent messages={messages.data.messages} omRecords={observations.data.history ?? []} />;
}

<MemoryDetailPanel>
  <MemoryStudioPanel onClose={close}>
    <Analysis agentId={agentId} threadId={threadId} />
  </MemoryStudioPanel>
</MemoryDetailPanel>;
```
