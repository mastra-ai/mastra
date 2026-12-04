---
title: Hosts Fetch, Domain Layouts Position — Render Data Through a Layout Component
impact: MEDIUM-HIGH
impactDescription: keeps the page shell stable across loading and ready states, prevents layout shift, and stops loading/ready markup from drifting apart
tags: structure, data-fetching, layout, skeleton, loading, composition, hosts
---

## Hosts Fetch, Domain Layouts Position — Render Data Through a Layout Component

When a screen needs data, split it in two:

1. A **layout component** — pure, no data, no hooks. It only positions named slots (`header`, `sidebar`, `content`, …) at the right place in the DOM. In `playground-ui` it is the root of the compound domain component (`structure-domain-components-no-fetch`).
2. The **host component** — a page in Studio (`packages/playground`), Platform, or an MCP app. It owns the query (a `@mastra/react/hooks/<domain>` hook, never one from `@mastra/playground-ui`) and branches on the four query states in order: skeletons while the query is pending, an error state when there is no cached data, an empty state when the query completed without a result, or the resolved domain parts.

Domain components in `playground-ui` never fetch; the fetching side of this rule always lives in the host.

The layout is rendered once and is shared by the loading and ready states, so the skeleton has the exact same structure as the final UI and the shell never jumps.

**Incorrect (layout duplicated between loading and ready states):**

```tsx
function AgentOverviewPage({ agentId }: { agentId: string }) {
  const { data: agent, isLoading } = useAgent({ agentId });

  if (isLoading) {
    return (
      <div className="grid grid-cols-[1fr_320px] gap-4">
        <Skeleton className="h-10" />
        <Skeleton className="h-64" />
      </div>
    );
  }

  return (
    <div className="grid grid-cols-[1fr_300px] gap-6">
      <AgentHeader agent={agent} />
      <AgentTools tools={agent.tools} />
    </div>
  );
}
```

The two grids already disagree (`320px`/`gap-4` vs `300px`/`gap-6`): the page shifts when data arrives, and every layout change must be made twice.

**Also incorrect (layout mixed with fetching and branching):**

```tsx
function AgentOverviewPage({ agentId }: { agentId: string }) {
  const { data: agent, isLoading } = useAgent({ agentId });

  return (
    <div className="grid grid-cols-[1fr_300px] gap-6">
      {isLoading ? <Skeleton className="h-10" /> : <AgentHeader agent={agent} />}
      <aside className="sticky top-0">
        {isLoading ? <Skeleton className="h-64" /> : <AgentTools tools={agent.tools} />}
      </aside>
    </div>
  );
}
```

Positioning, fetching, and state branching all live in one component; the layout cannot be reused by another host or read on its own.

**Correct (domain layout positions slots; the host branches what goes in them):**

```tsx
// playground-ui/src/domains/agents/components/agent-overview/agent-overview-layout.tsx — pure positioning, no data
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
// packages/playground/src/pages/agents/agent-overview-page.tsx — host: owns the data, picks skeleton OR resolved parts
import { useAgent } from '@mastra/react/hooks/agents';

function AgentOverviewPage({ agentId }: { agentId: string }) {
  const { data: agent, isPending, error } = useAgent({ agentId });

  if (isPending) {
    return <AgentOverview header={<AgentOverview.HeaderSkeleton />} tools={<AgentOverview.ToolsSkeleton />} />;
  }

  if (error && !agent) return <ErrorState error={error} />;
  if (!agent) return <EmptyState titleSlot="Agent not found" />;

  return (
    <AgentOverview
      header={<AgentOverview.Header agent={agent} />}
      tools={<AgentOverview.Tools tools={agent.tools} />}
    />
  );
}
```

`AgentOverview` is the compound export whose root is `AgentOverviewLayout` (see `structure-domain-components-no-fetch`).

### Guidelines

- **Layout components are dumb.** Slot props are `ReactNode`; no hooks, no data types, no `isLoading` prop. If the layout needs to know about loading, the branching is in the wrong place. An optional slot (`tools?: ReactNode`) takes no space when a host omits it or passes an empty node (`null`, `false`, e.g. `tools={show && <Tools />}`): no reserved column, no gap.
- **Branch per state, not per slot.** Use early returns in the fixed order `isPending` → error without usable data → no data → resolved (see `structure-early-return-render-branches`) to pick a whole set of slot contents; avoid an `isLoading ? … : …` ternary in every slot, and never write `isLoading || !data` in one guard.
- **Domain parts receive resolved data.** `AgentOverview.Header` takes `agent`, not `agent | undefined` — absence is handled by the host's branch (see `types-no-null`, `structure-derive-dont-duplicate`).
- **Each domain part has a matching skeleton** with the same footprint, so the slot keeps its size across states.
- **Independent data per slot:** if slots fetch independently, the host renders one small host component per slot that owns its own query and picks the skeleton or the resolved part, instead of hoisting one loading state over the whole layout. These per-slot components live in the host, never in `playground-ui`; the domain layout still positions them.
- Error and empty states may replace the layout entirely or fill a slot — pick one per screen and stay consistent.

Smell: a data-fetching component that contains both positioning markup (`grid`, `flex`, `sticky`, column widths) and `isLoading` checks, or the same wrapper markup written once for the skeleton and once for the ready UI. Extract a `<XLayout>` with slot props into the domain and branch the slot contents in the host instead. A query hook inside the layout or a domain part is a violation of `structure-domain-components-no-fetch`.
