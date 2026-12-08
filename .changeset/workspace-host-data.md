---
'@mastra/playground-ui': minor
---

The workspace browser and two agent components no longer load anything themselves. Your app loads the data with the hooks from `@mastra/react/hooks/workspace`, `@mastra/react/hooks/agents` and `@mastra/react/hooks/memory`, and passes it in. The workspace browser is now a `Workspace` compound component whose parts you place.

**Why:** any app can host these components, each part loads on its own, and nothing is passed down through several components.

- Removed `WorkspaceTreeView` and its `renderPreview` option. Compose `Workspace.Root` with `Workspace.Panes`, `Workspace.Aside`, `Workspace.Tree` and `Workspace.ActiveFile` instead. `Workspace.Tree` takes the top-level entries as `root` and the `listings` of the open folders, which `useWorkspaceContext().expandedFolders` names. `Workspace.FilePreview` takes the open file. `Workspace.Empty`, `Workspace.TreeSkeleton`, `Workspace.TreeError`, `Workspace.FileSkeleton`, `Workspace.FileError`, `Workspace.SearchResults`, `Workspace.SearchEmpty`, `Workspace.SearchError` and `Workspace.SearchResultsSkeleton` cover the other states.
- `Workspace.CreateDirectory` takes `onCreateDirectory`, and `Workspace.Tree` takes `onDelete` and `onCreateDirectory`, instead of reading them from `Workspace.Root`. The tree's `onCreateDirectory` also gets the folder the user typed the name in, which is the listing to reload: a name can hold slashes.
- Images a markdown file links inside the workspace are drawn by the component you pass to `Workspace.FilePreview` as `workspaceImage`. It gets the image's workspace `path`; draw it with `Workspace.Image`.
- `WorkspaceAddSkill` takes `onQueryChange`, plus the `skills` to pick from and the `preview` of the picked skill as nodes. Build them with `WorkspaceAddSkillList`, `WorkspaceAddSkillPreview` and their skeletons. `useWorkspaceAddSkillContext()` gives the picked skill and whether the query searches skills.sh.
- `AgentCombobox` takes the `agents` to pick from. Show `AgentComboboxSkeleton` or `AgentComboboxError` while they load or when they fail. When a reload fails but you still have the agents, render `AgentComboboxReloadError` and disable `AgentCombobox`.
- `AgentMemoryConfig` takes the agent's memory `config` instead of `agentId`. Show `AgentMemoryConfigSkeleton`, `AgentMemoryConfigError` or `AgentMemoryConfigEmpty` while it loads, when it fails, or when the agent has no memory.

```tsx
// Before
<WorkspaceTreeView workspaceId={workspaceId} activeFilePath={file} onActiveFileChange={setFile} onDelete={remove} />;

// After
import { Workspace, useWorkspaceContext } from '@mastra/playground-ui/domains/workspace';
import type { WorkspaceDeleteHandler, WorkspaceFolderListing } from '@mastra/playground-ui/domains/workspace';
import { ROOT_PATH } from '@mastra/playground-ui/domains/workspace/path';
import { useWorkspaceDirectories, useWorkspaceDirectory, useWorkspaceFileContent } from '@mastra/react/hooks/workspace';

// `remove` deletes the entry, then closes it with `useWorkspaceContext().forgetEntry` and lists its folder again.
function Tree({ workspaceId, remove }: { workspaceId: string; remove: WorkspaceDeleteHandler }) {
  const { expandedFolders } = useWorkspaceContext();
  const root = useWorkspaceDirectory({ workspaceId, path: ROOT_PATH });
  const folders = useWorkspaceDirectories({ workspaceId, paths: expandedFolders });

  if (root.isPending) return <Workspace.TreeSkeleton />;
  if (root.isLoadingError) return <Workspace.TreeError error={root.error} />;
  const listings = new Map(
    expandedFolders.map((path, index): [string, WorkspaceFolderListing] => {
      const folder = folders[index];
      if (!folder || folder.isPending) return [path, { status: 'pending' }];
      if (folder.isLoadingError) return [path, { status: 'error', error: folder.error }];
      return [path, { status: 'loaded', entries: folder.data }];
    }),
  );
  return <Workspace.Tree root={root.data} listings={listings} onDelete={remove} />;
}

function OpenFile({ workspaceId, path }: { workspaceId: string; path: string }) {
  const { data, isPending, isLoadingError, error } = useWorkspaceFileContent({ workspaceId, path });
  if (isPending) return <Workspace.FileSkeleton />;
  if (isLoadingError) return <Workspace.FileError error={error} />;
  return <Workspace.FilePreview file={{ path, content: data.content, mimeType: data.mimeType }} />;
}

<Workspace.Root activeFilePath={file} onActiveFileChange={setFile}>
  <Workspace.Panes>
    <Workspace.Aside>
      <Workspace.AsideHeader>
        <Workspace.AsideTitle />
      </Workspace.AsideHeader>
      <Tree workspaceId={workspaceId} remove={remove} />
    </Workspace.Aside>
    <Workspace.ActiveFile>
      <Workspace.ActiveFileHeader>
        <Workspace.FilePath />
      </Workspace.ActiveFileHeader>
      <Workspace.ActiveFileContent>
        {file ? <OpenFile workspaceId={workspaceId} path={file} /> : null}
      </Workspace.ActiveFileContent>
    </Workspace.ActiveFile>
  </Workspace.Panes>
</Workspace.Root>;
```

```tsx
// Before
<AgentCombobox value={agentId} />;
<AgentMemoryConfig agentId={agentId} />;

// After
import { AgentCombobox } from '@mastra/playground-ui/domains/agents/agent-combobox';
import { AgentComboboxError } from '@mastra/playground-ui/domains/agents/agent-combobox-error';
import { AgentComboboxReloadError } from '@mastra/playground-ui/domains/agents/agent-combobox-reload-error';
import { AgentComboboxSkeleton } from '@mastra/playground-ui/domains/agents/agent-combobox-skeleton';
import { AgentMemoryConfig } from '@mastra/playground-ui/domains/agents/config/agent-memory-config';
import { AgentMemoryConfigEmpty } from '@mastra/playground-ui/domains/agents/config/agent-memory-config-empty';
import { AgentMemoryConfigError } from '@mastra/playground-ui/domains/agents/config/agent-memory-config-error';
import { AgentMemoryConfigSkeleton } from '@mastra/playground-ui/domains/agents/config/agent-memory-config-skeleton';
import { useAgents } from '@mastra/react/hooks/agents';
import { useMemoryConfig } from '@mastra/react/hooks/memory';

const { data: agents, isPending, isLoadingError, error } = useAgents();
if (isPending) return <AgentComboboxSkeleton />;
if (isLoadingError) return <AgentComboboxError error={error} />;
return (
  <>
    {error ? <AgentComboboxReloadError error={error} /> : null}
    <AgentCombobox agents={agents} value={agentId} disabled={Boolean(error)} />
  </>
);

const memory = useMemoryConfig({ agentId });
if (memory.isPending) return <AgentMemoryConfigSkeleton />;
if (memory.isLoadingError) return <AgentMemoryConfigError onRetry={() => memory.refetch()} />;
if (!memory.data.config) return <AgentMemoryConfigEmpty />;
return <AgentMemoryConfig config={memory.data.config} />;
```
