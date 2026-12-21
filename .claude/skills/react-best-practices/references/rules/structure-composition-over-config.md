---
title: Compose Components, Don't Map Config Objects
impact: MEDIUM
impactDescription: a config array invents an intermediate shape every reader must decode, hides which data each item depends on, and drifts as items diverge
tags: structure, composition, readability, data-fetching, maintainability
---

## Compose Components, Don't Map Config Objects

When a component renders a known, fixed set of items, write one component per item and compose them with explicit JSX props. Don't build an array of config objects and `.map` it onto a presentational component — that invents a shape which gets remapped onto props, two translations for zero gain. A config array is only justified when the list is dynamic (driven by data, not code); a fixed set of features, capabilities, or tabs is code: declare each one.

**Incorrect (config array remapped onto a component shape):**

```tsx
function CapabilitiesPanel({ agentId }: { agentId: string }) {
  const { data: memory, isLoading: isMemoryLoading } = useMemory({ agentId });
  const { data: agent, isLoading: isAgentLoading } = useAgent({ agentId });

  const capabilities: Capability[] = [
    { id: 'memory', label: 'Memory', status: getMemoryStatus(isMemoryLoading, memory) /* ... */ },
    { id: 'tools', label: 'Tools', status: getToolsStatus(isAgentLoading, agent) /* ... */ },
    // every new capability grows this array and its helper zoo
  ];

  return capabilities.map(capability => <CapabilityRow key={capability.id} capability={capability} />);
}
```

The parent hoists every query and threads `isLoading` flags into per-item status helpers — pseudo-render logic living outside any component.

**Correct (one component per item; each owns its data and loading):**

```tsx
// host (e.g. packages/playground) — per-item components own their @mastra/react query
import { useAgent } from '@mastra/react/hooks/agents';
import { useMemory } from '@mastra/react/hooks/memory';

function MemoryCapability({ agentId }: { agentId: string }) {
  const { data: memory, isPending, error } = useMemory({ agentId });

  if (isPending) return <CapabilityRowSkeleton label="Memory" />;
  if (error && !memory) return <CapabilityRow label="Memory" status="Unavailable" enabled={false} />;
  if (!memory) return <CapabilityRow label="Memory" status="Unknown" enabled={false} />;

  return <CapabilityRow label="Memory" status={memory.result ? 'On' : 'Off'} enabled={memory.result} />;
}

function ToolsCapability({ agentId }: { agentId: string }) {
  const { data: agent, isPending, error } = useAgent({ agentId });

  if (isPending) return <CapabilityRowSkeleton label="Tools" />;
  if (error && !agent) return <CapabilityRow label="Tools" status="Unavailable" enabled={false} />;
  if (!agent) return <CapabilityRow label="Tools" status="Unknown" enabled={false} />;

  const count = Object.keys(agent.tools).length;
  return <CapabilityRow label="Tools" status={String(count)} enabled={count > 0} />;
}

function CapabilitiesPanel({ agentId }: { agentId: string }) {
  return (
    <>
      <MemoryCapability agentId={agentId} />
      <ToolsCapability agentId={agentId} />
    </>
  );
}
```

`CapabilityRow` is the domain part from `playground-ui`: it takes resolved props and never fetches. The per-item fetching components (`MemoryCapability`, `ToolsCapability`) are host components, because domain components never fetch (`structure-domain-components-no-fetch`). Inside `playground-ui`, apply the same rule with props instead of queries: one part per item, each taking its resolved data from the host.

TanStack Query dedupes the requests across instances (`client-request-dedupe`), so per-component ownership costs no extra network, and each component that owns a query branches on its four states — pending, error, no data, resolved — in that order (`structure-early-return-render-branches`). If an aggregate over the set is needed (a count, a summary), derive it in a sibling component from the same deduped queries via small shared pure functions — don't resurrect the config array for it.

Smell: a `const items: SomeShape[] = [...]` literal followed by `items.map(item => <Row {...item} />)`; status helpers taking `isLoading`/`enabled` flags as parameters; adding a feature means editing an array instead of adding a component.
