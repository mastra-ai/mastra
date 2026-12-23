---
title: Domain Components Are Compound Layouts and Never Fetch
impact: HIGH
impactDescription: the same domain UI renders in every host (Studio, Platform, MCP apps) because data, actions, and part selection come from the host instead of being baked into the component
tags: structure, domain, compound, composition, layout, data-fetching, hosts
---

## Domain Components Are Compound Layouts and Never Fetch

Domain components (`packages/playground-ui/src/domains`) are rendered by several **hosts**: Studio (`packages/playground`), Platform, and MCP apps. Each host gets its data in its own way and shows a different subset of the UI. A domain component therefore:

1. **MUST NEVER fetch data.** No `@mastra/react` data hook, no `useQuery`/`useMutation`, no `useMastraClient`, no `fetch`. Every part receives resolved data as props (a filter list gets `filters`, even when the backend provides them) and exposes actions as callbacks (`onCreate`, `onEdit`, `onDelete`, …). The host runs the query and the mutation.
2. **MUST use the layout pattern.** A pure layout component positions named `ReactNode` slots (`structure-data-fetching-layout`). It has no hooks, no data types, and no loading flag.
3. **Is a compound component.** The layout is the root; the parts and their matching skeletons are static members: `AgentOverview`, `AgentOverview.Header`, `AgentOverview.HeaderSkeleton`, … Each part lives in its own file (`structure-single-responsibility`).

**Data hooks live in `@mastra/react`** (`client-sdks/react/src/hooks/<domain>/`). Hosts import them from `@mastra/react/hooks/<domain>`, **never from `@mastra/playground-ui`**. New code in `playground-ui` must not define, export, or re-export data hooks; if a host needs a hook that doesn't exist, add it to `@mastra/react`. Some domain barrels (`playground-ui/src/domains/*/index.ts`, `*/hooks/index.ts`) still re-export `@mastra/react` hooks: those re-exports are legacy, hosts don't import from them, and they are removed during the migration. UI-only hooks (local state, media queries, form state) stay in `playground-ui`.

Composition is how each host adapts the UI: it picks which part goes in which slot, leaves out slots it doesn't need, and passes only the callbacks for actions it supports. The domain component never knows which host renders it.

**Incorrect (domain component fetches and branches on the host):**

```tsx
// playground-ui/src/domains/agents/components/agent-overview.tsx
import { useAgent } from '@mastra/react/hooks/agents';

export function AgentOverview({ agentId, readOnly }: { agentId: string; readOnly?: boolean }) {
  const { data: agent, isPending, error } = useAgent({ agentId });

  if (isPending) return <AgentOverviewSkeleton />;
  if (error && !agent) return <ErrorState error={error} />;
  if (!agent) return <EmptyState titleSlot="Agent not found" />;

  return (
    <div className="grid grid-cols-[1fr_300px] gap-6">
      <AgentHeader agent={agent} />
      {readOnly ? undefined : <AgentTools tools={agent.tools} />}
    </div>
  );
}
```

It renders only where a `MastraReactProvider` and a query client exist, so an MCP app that already holds the agent (from a tool result, for example) cannot use it. Every new host adds another flag (`readOnly`, `hideTools`, `variant="mcp"`), and no host can move, replace, or add a part.

**Also incorrect (host imports a data hook from playground-ui):**

```tsx
import { useAgent } from '@mastra/playground-ui/domains/agents/hooks/use-agent';
```

**Correct — domain side: a pure layout, pure parts, one compound export:**

```tsx
// playground-ui/src/domains/agents/components/agent-overview/agent-overview-layout.tsx
interface AgentOverviewLayoutProps {
  header: ReactNode;
  tools?: ReactNode;
}

export function AgentOverviewLayout({ header, tools }: AgentOverviewLayoutProps) {
  const hasTools = Boolean(tools);

  return (
    <div className={cn('grid gap-6', hasTools && 'grid-cols-[1fr_300px]')}>
      {header}
      {hasTools ? <aside className="sticky top-0">{tools}</aside> : undefined}
    </div>
  );
}
```

```tsx
// playground-ui/src/domains/agents/components/agent-overview/agent-overview-tools.tsx
interface AgentOverviewToolsProps {
  tools: GetAgentResponse['tools'];
  onToolClick?: (toolId: string) => void;
}

export function AgentOverviewTools({ tools, onToolClick }: AgentOverviewToolsProps) {
  // renders the list; a row is clickable only when `onToolClick` is passed
}
```

```tsx
// playground-ui/src/domains/agents/components/agent-overview/agent-overview.tsx
export const AgentOverview = Object.assign(AgentOverviewLayout, {
  Header: AgentOverviewHeader,
  HeaderSkeleton: AgentOverviewHeaderSkeleton,
  Tools: AgentOverviewTools,
  ToolsSkeleton: AgentOverviewToolsSkeleton,
});
```

**Correct — host side: each host fetches (or receives) data, branches, and composes:**

```tsx
// Studio (packages/playground): queries via @mastra/react, full UI, navigation action
import { useAgent } from '@mastra/react/hooks/agents';
import { AgentOverview } from '@mastra/playground-ui/domains/agents/components/agent-overview/agent-overview';

function AgentOverviewPage({ agentId }: { agentId: string }) {
  const { data: agent, isPending, error } = useAgent({ agentId });
  const navigate = useNavigate();

  if (isPending) {
    return <AgentOverview header={<AgentOverview.HeaderSkeleton />} tools={<AgentOverview.ToolsSkeleton />} />;
  }

  if (error && !agent) return <ErrorState error={error} />;
  if (!agent) return <EmptyState titleSlot="Agent not found" />;

  return (
    <AgentOverview
      header={<AgentOverview.Header agent={agent} />}
      tools={<AgentOverview.Tools tools={agent.tools} onToolClick={toolId => navigate(`/tools/${toolId}`)} />}
    />
  );
}
```

```tsx
// MCP app: the agent arrives already resolved; read-only, no tools panel
function AgentOverviewApp({ agent }: { agent: GetAgentResponse }) {
  return <AgentOverview header={<AgentOverview.Header agent={agent} />} />;
}
```

Mutations follow the same split: the part calls `onCreate(values)`; the host calls the `@mastra/react` mutation hook and passes down only what the part renders (for example `submitting`).

### Guidelines

- **The host owns loading, error, and empty states.** It branches with early returns in the fixed order `isPending` (skeleton parts) → `error` without cached data (error state) → no data (empty state) → resolved parts, and never merges the empty case into the loading branch (`structure-early-return-render-branches`). Parts take resolved data, never `T | undefined` (`types-no-null`).
- **Adapt per host by composition, not flags.** Leave out a slot, swap a part, or omit a callback to hide its action. Never add `isStudio`, `isMcpApp`, `readOnly`, `hideX`, or `variant` props that only exist to tell hosts apart.
- **Props where they make sense.** A small, closed part can take plain props instead of sub-parts; split into compound members once hosts need to choose, reorder, or replace pieces (`structure-narrow-apis`).
- **Independent loading per slot** stays possible: the host renders one small host component per slot that owns its query and picks the skeleton or the resolved part. Those components live in the host, not in `playground-ui`.
- **Legacy:** some existing domain components still call data hooks, and some domain barrels re-export them. Never add a hook call or a hook re-export to `playground-ui`; when you rework a component that fetches, lift its queries into the host(s).

Smell: an import from `@mastra/react/hooks/*`, `@tanstack/react-query`, or `useMastraClient` inside `packages/playground-ui/src/domains/**` (outside tests); a domain component that takes an id (`agentId`) only to look the entity up; a host importing a data hook from `@mastra/playground-ui`; a boolean or `variant` prop that exists only to tell hosts apart.
