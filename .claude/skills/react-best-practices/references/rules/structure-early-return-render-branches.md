---
title: Branch the Body, Keep One Wrapper
impact: MEDIUM
impactDescription: a ternary tree buries the layout, and duplicating the wrapper in every early return is its own smell that drifts as branches change
tags: structure, readability, rendering, control-flow, maintainability
---

## Branch the Body, Keep One Wrapper

When a component renders mutually exclusive top-level states — loading, error, empty, or a mode switch — pick the view with guard clauses (early returns), but keep the layout wrapper in ONE place. Don't ternary the whole returned JSX, and don't paste the wrapper into every branch either. Wrap a small body component that returns the bare content for each state.

**Incorrect (a ternary tree inside the wrapper):**

```tsx
return <Panel>{isLoading ? <Skeleton /> : isDetailOpen ? <Detail /> : <List items={items} />}</Panel>;
```

**Also incorrect (the wrapper duplicated in every early return):**

```tsx
if (isLoading)
  return (
    <Panel>
      <Skeleton />
    </Panel>
  );
if (isDetailOpen)
  return (
    <Panel>
      <Detail />
    </Panel>
  );
return (
  <Panel>
    <List items={items} />
  </Panel>
);
```

**Also incorrect (passing query state down for the child to sort out):**

```tsx
function ThingPanel({ itemId, isDetailOpen }: ThingPanelProps) {
  const query = useItems(itemId);

  return (
    <Panel>
      <PanelBody {...query} isDetailOpen={isDetailOpen} />
    </Panel>
  );
}
```

**Correct (one wrapper; the body owns the query source and branches from it):**

```tsx
function PanelBody({ itemId, isDetailOpen }: { itemId: string; isDetailOpen: boolean }) {
  const { data: items, isPending, error } = useItems(itemId);

  if (isPending) return <Skeleton />;
  if (error && !items) return <ErrorState error={error} />;
  if (!items || items.length === 0) return <EmptyState titleSlot="No items yet" />;
  if (isDetailOpen) return <Detail items={items} />;
  return <List items={items} />;
}

function ThingPanel({ itemId, isDetailOpen }: ThingPanelProps) {
  return (
    <Panel>
      <PanelBody itemId={itemId} isDetailOpen={isDetailOpen} />
    </Panel>
  );
}
```

### Query states: four branches, in this order

A component that owns a query MUST branch on its four states with early returns, in this order, each with its own UI:

1. `isPending` → skeleton, with the same footprint as the resolved UI
2. `error` with no usable data → error state
3. no data — the query completed without a result (`null`/`undefined`, or an empty collection the view has nothing to show for) → empty state
4. resolved data → the real UI, whose children receive non-optional data

The missing-data check depends on the result shape, so decide it case by case. `!agent` works for the object results in the examples below; a query that can resolve to `false`, `0`, or `''` needs an explicit `=== undefined` check, and a collection may need its own empty check.

Use `isPending`, not `isLoading`, for the first branch. `isPending` stays true until the query has data or an error: while it loads, and also before it runs (disabled, or paused offline). In TanStack Query v5, `isLoading` is `isPending && isFetching`, so it is `false` for a query that hasn't run, which then falls through to the empty state and shows "not found" before any request. The empty state is only for a query that completed without a result. Don't mount a query owner before its inputs exist either: narrow at the caller (`client-request-dedupe`) so a disabled query doesn't sit on a skeleton.

Never merge the empty case into the loading guard. When a query completes without data (an unknown id, a hook that resolves to `null`), `isLoading || !data` keeps the skeleton up forever instead of telling the user there is nothing. Don't drop the error branch either: an error must render its own state, not fall through to the empty state. But use it only when there is no usable data: when a background refetch fails, TanStack Query sets `error` and keeps the cached `data`, and a bare `if (error)` would replace usable content with an error screen. With cached data, keep rendering the resolved UI and surface the refetch error inline if it matters.

```tsx
// Incorrect: an unknown agent shows a skeleton forever, and errors are never shown
if (isLoading || !agent) return <AgentOverviewSkeleton />;
return <AgentOverviewContent agent={agent} />;

// Correct
if (isPending) return <AgentOverviewSkeleton />;
if (error && !agent) return <ErrorState error={error} />;
if (!agent) return <EmptyState titleSlot="Agent not found" />;
return <AgentOverviewContent agent={agent} />;
```

Prefer colocating the query with the branch that renders its result. The component that calls `useQuery` or a data hook owns that hook's pending and error states; do not spread query props into a child just so the child can rediscover loading/error responsibility.

If a parent must call the query because multiple sibling regions share the data, that parent is the data owner. It should branch on `isPending`, `error`, and missing data before rendering ready children, then pass those children only the data and view flags they can render.

Hooks must run before the first branch, so if the body component owns the query hook, it handles its own loading/error/empty guards above the ready branch. Lifting the wrapper to the parent is the same idea — wherever it lives, it appears once.

This applies only to **mutually exclusive** views. When regions coexist in the layout — `<Panel><Detail /><List /></Panel>` — do not hoist one skeleton over both; let each child own its loading state (a skeleton colocated inside `<Detail />` / `<List />`). A top-level early return there would wrongly hide siblings.

Smell: the component's `return` is `a ? <X/> : b ? <Y/> : <Z/>`, or the same layout shell (`<Panel>`, `<Card>`, `<Layout>`) is repeated across several `return`s. Lift the shell out and branch the body. Also a smell: `isLoading || !data` in one guard, `isLoading` as the first branch of a query owner (use `isPending`), a bare `if (error)` that hides cached data on a refetch error, or a query owner with no `error` branch or no empty branch.
