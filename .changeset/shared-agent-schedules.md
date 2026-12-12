---
'@mastra/playground-ui': minor
'@mastra/react': minor
---

Agent schedules can now be shown and managed from any host. `@mastra/playground-ui/domains/schedules` exports the schedules list and trigger history (moved from the Studio app), and a new `AgentSchedules` part that lists an agent's schedules and lets people add, pause and remove them. Like other domain parts, they take data as props: render `SchedulesListSkeleton` or `ScheduleTriggersListSkeleton` while loading, and pass `ScheduleTriggersListNextPage` or `ScheduleTriggersListLoadingMore` as children while paging.

```tsx
const { data: schedules = [] } = useSchedules({ agentId });
const create = useCreateSchedule();
const remove = useDeleteSchedule();

<AgentSchedules
  schedules={schedules}
  canEdit
  onCreate={input => create.mutateAsync({ agentId, ...input })}
  onToggle={(id, action) => (action === 'pause' ? client.pauseSchedule(id) : client.resumeSchedule(id))}
  onRemove={id => remove.mutateAsync(id)}
/>;
```

`@mastra/react` adds `useCreateSchedule` and `useDeleteSchedule`.
