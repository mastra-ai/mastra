---
'@mastra/playground-ui': minor
---

Apps can now draw their real shell and sidebar from the first frame while they boot, instead of a full-screen loader, and the sidebar no longer jumps when its data arrives.

**Added**

- `AppShellSkeleton`: the app shell while an app boots (session, config, permissions), with the app's real header and nav.
- `useLastKnown(key, value, isValue)` (`@mastra/playground-ui/hooks/use-last-known`): the value once it loads, else the last value this browser saw for `key`. Nav items that depend on data render as they did last time on reload, and hold their place with a skeleton row only on a first visit.
- `SidebarLink.isPending`, `Sidebar.NavSkeletonRow` and `Sidebar.NavSkeleton`: a skeleton row the size of a real nav row, for items whose visibility isn't known yet.
- `FactoryBoardsNav newBoardPending`: holds New board's place while the viewer's permission loads.

```tsx
const hasWorkspaces = useLastKnown(`app:${serverUrl}:has-workspaces`, workspaces && workspaces.length > 0, isBoolean);

<AppShellSkeleton header={<Sidebar.Header>…</Sidebar.Header>} nav={<Sidebar.Sections sections={sections} />} />
```

**Deprecated**

- `SidebarNavigationSkeleton` from `domains/factory`: use `Sidebar.NavSkeleton`.
