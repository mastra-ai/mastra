---
'@mastra/playground-ui': minor
---

The Factory session host now takes values and callbacks instead of query hooks. `SessionHostData` carries the records the session shows (`project`, `viewer`, `userSession`, `parkedSessionIds`, `voice`) and the writes it makes (`takeSessionOwnership`, `readPlanFile`, `onWorkspaceRunCompleted`, `onWorkspaceFilesChanged`). The host reads them through its own query cache. A record is absent until the host has it, and the session view never waits on one. Components that read or wrote host data are now pure:

- `SubmitPlanCard` takes the plan file as `file`. `SubmitPlanCardSkeleton` shows while the host reads it.
- `TakeOwnershipDialog` calls `takeSessionOwnership`.
- `WorkspaceSection` takes `branchPlaceholder` (for example `<WorkspaceBranchSkeleton />`) instead of `loading`.

The host provides the components that need its own reads through `SessionHost.slots` (`SubmitPlan`). It names the open session's workspace with `SessionHost.workspacePath`.

Before:

```tsx
const data: SessionHostData = {
  useProject: () => useProjectQuery(factoryProjectId),
  useViewer: () => useViewerQuery(),
  useUserSession: id => useUserSessionQuery(id),
  useSessionList: () => useSessionListQuery(),
  useTakeSessionOwnership: () => useTakeOwnershipMutation(),
  pullRequestSubscriptions: { use: useSubscriptionsQuery, invalidate },
  // ...writes
};
```

After:

```tsx
import { usePlanFileReader, useSessionVoice, useWorkspaceRefresh } from '@mastra/react/hooks/factory';

const { data: project } = useProjectQuery(factoryProjectId);
const { data: viewer } = useViewerQuery();
const voice = useSessionVoice(factoryProjectId);
const readPlanFile = usePlanFileReader(workspacePath);
const { onWorkspaceRunCompleted, onWorkspaceFilesChanged } = useWorkspaceRefresh();

const data = useMemo<SessionHostData>(
  () => ({ ...writes, project, viewer, voice, readPlanFile, onWorkspaceRunCompleted, onWorkspaceFilesChanged }),
  [writes, project, viewer, voice, readPlanFile, onWorkspaceRunCompleted, onWorkspaceFilesChanged],
);
const host = { ...route, data, workspacePath, slots: { SubmitPlan: HostSubmitPlanCard } };
```

The following are removed: `useThreadSubscriptions`, `useHostSessionRepository`, `useChatModelScope`, `useThreadWorkspacePath`, `useInvalidateWorkspaceChangesOnRunCompletion`, `useRefreshWorkspaceFilesOnToolCalls`, `newChatCatalogTarget`, `SessionList` and `SessionTakeOwnership`. The workspace refresh is now two detectors, `useOnWorkspaceRunCompleted` and `useOnWorkspaceFilesChanged`, that call the host's callbacks. `newChatCatalogTarget` and `useChatModelCatalogRead` now live in `@mastra/react/hooks/factory`.

**Platform migration** (a host that fills `SessionHostContext` for a managed agent session)

- Delete the fake `useProject`, `useProjects`, `useProjectSettings`, `useViewer`, `useUserSession`, `useSessionList`, `useSessionRepository`, `pullRequestSubscriptions`, `useTakeSessionOwnership` and `useSessionCard` members.
- Pass `viewer` as a value, keeping today's: `{ authEnabled: true, user }` with the user from `useAuth`.
- Leave out `project`, `userSession`, `parkedSessionIds`, `takeSessionOwnership`, `readPlanFile`, the workspace callbacks, `workspacePath` and `slots.SubmitPlan`. A managed agent session has none of them.
- Keep the "Add credits" action on a gateway out-of-credits error by wrapping the session in `<GatewayCreditsProvider credits={credits && { ...credits, onAddCredits: openAddCreditsDialog }}>` from `@mastra/playground-ui/domains/llm`, with `credits` from `useMastraGatewayCreditsQuery(factoryProjectId).data` in `@mastra/react/hooks/factory` (undefined until it loads). `onAddCredits` opens Platform's own Add credits dialog in place; without it the action links to the credits' `addCreditsUrl` in a new tab. When `canAddCredits` is `false`, it says to ask an admin instead. With neither a handler nor a URL, or without the provider, the error shows no action.
- Optionally, add voice with `useSessionVoice` from `@mastra/react/hooks/factory`.
