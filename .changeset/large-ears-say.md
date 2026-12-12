---
'@mastra/playground-ui': minor
---

Added `TimelineChart`: stacked tracks over one time range, each with its own scale, showing a value as an area, events as clickable dots or ticks, and a dashed threshold.

```tsx
<TimelineChart domain={[start, end]}>
  <TimelineChartTrack
    label="Messages"
    color="var(--chart-green)"
    points={[{ x: start, y: 1200 }]}
    events={[{ x: start, id: 'msg-1', label: 'User message' }]}
    threshold={30000}
    onEventClick={event => openMessage(event.id)}
  />
  <TimelineChartAxis />
</TimelineChart>
```

`Sankey` now also takes counted links (`nodes` and `links`) instead of one record per trace.

```tsx
<Sankey
  columns={[
    { id: 'goal', label: 'Goal' },
    { id: 'outcome', label: 'Outcome' },
  ]}
  nodes={[
    { id: 'refund', columnId: 'goal', label: 'Request a refund' },
    { id: 'resolved', columnId: 'outcome', label: 'Resolved' },
  ]}
  links={[{ source: 'refund', target: 'resolved', value: 980 }]}
>
  <SankeyChart />
</Sankey>
```
