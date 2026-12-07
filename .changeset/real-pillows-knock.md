---
'@mastra/playground-ui': minor
---

Removed domain components that Studio, Factory and Platform no longer render.

**Removed**

- `ViewGate` from `@mastra/playground-ui/domains/dashboards`: call `widgetGate()`, which it wrapped, and render from its result.

  ```tsx
  // Before
  <ViewGate queries={queries} env={env} pending={gate => <Pending gate={gate} />}>
    {(page, blocked) => <Chart page={page} blocked={blocked} />}
  </ViewGate>;

  // After
  const gate = widgetGate(queries, env);
  if (gate.status === 'hidden') return null;
  if (gate.status === 'pending') return <Pending gate={gate.gate} />;
  return <Chart page={gate.page} blocked={gate.blocked} />;
  ```

- `MemoryDetailPanel` from `@mastra/playground-ui/domains/memory/components`: render `MemoryStudioPanel`, which it wrapped, with the same props.
- `DateRangeSelector` from `@mastra/playground-ui/domains/metrics/components`, deprecated earlier: use `MetricsTimeRangeChip`.
- `SubSectionHeader` from `@mastra/playground-ui/domains/prompt-blocks`: use `SectionHeader`.
- `ObservationalMemoryDisplay` from `@mastra/playground-ui/domains/memory/components`: no replacement. Render the observational memory record with your own component.
- `AgentConversationThreads` and `AgentConversationSidebar` from `@mastra/playground-ui/domains/agents/components/*`: no replacement. Build the thread list from `useThreads()` (`@mastra/react/hooks/memory`).
- `AgentMemorySettings` from `@mastra/playground-ui/domains/agents/config/agent-memory-settings`: no replacement. Show the agent's memory config with your own component.
