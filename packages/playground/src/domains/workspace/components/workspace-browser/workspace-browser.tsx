import { Workspace } from '@mastra/playground-ui/domains/workspace';
import type {
  WorkspaceAddSkillOptions,
  WorkspaceCreateDirectoryHandler,
  WorkspaceDeleteHandler,
} from '@mastra/playground-ui/domains/workspace';
import type { ReactNode } from 'react';
import { WorkspaceActiveFilePreview } from './workspace-active-file-preview';
import { WorkspaceAddSkillAction } from './workspace-add-skill-action';
import { WorkspaceCreateDirectoryAction } from './workspace-create-directory-action';
import { WorkspaceEmptyGate } from './workspace-empty-gate';
import { WorkspaceFileTree } from './workspace-file-tree';
import { WorkspaceIdContext } from './workspace-id-context';
import { WorkspaceSearchHits } from './workspace-search-hits';

export interface WorkspaceBrowserProps {
  workspaceId: string;
  /** Workspace-relative path of the open file (e.g. `src/index.ts`), or `undefined`. Controlled by the parent. */
  activeFilePath?: string;
  /** Called when the user opens a file, or with `undefined` when a delete closes it. */
  onActiveFileChange: (path: string | undefined) => void;
  /** Enables the delete action on tree rows. Omit to hide it. For directories, delete recursively. */
  onDelete?: WorkspaceDeleteHandler;
  /** Enables the "New folder" actions. Receives a workspace-relative path. Omit to hide them. */
  onCreateDirectory?: WorkspaceCreateDirectoryHandler;
  /** Folders (and their contents) where delete and new folder are unavailable. Use `.` for the whole workspace. */
  readOnlyPaths?: string[];
  /** Include file search. Defaults to true. */
  searchFiles?: boolean;
  /** Include skill search. Defaults to true. The search action hides when both are false. */
  searchSkills?: boolean;
  /** Total files, shown as `N Files` in the aside title. Omit to show a plain `Files`. */
  fileCount?: number;
  /** Total skills, shown as `N Skills` next to the files. Omit to hide. */
  skillCount?: number;
  /** Extra icon buttons rendered in the aside header, after search and new folder. */
  asideActions?: ReactNode;
  /** Enables the "Add skill" action (aside header and empty state) with its skills.sh dialog. Omit to hide it. */
  addSkill?: WorkspaceAddSkillOptions;
}

/** Browses a workspace's files: the tree or the search beside the open file. */
export function WorkspaceBrowser({
  workspaceId,
  activeFilePath,
  onActiveFileChange,
  onDelete,
  onCreateDirectory,
  readOnlyPaths,
  searchFiles = true,
  searchSkills = true,
  fileCount,
  skillCount,
  asideActions,
  addSkill,
}: WorkspaceBrowserProps) {
  return (
    <WorkspaceIdContext value={workspaceId}>
      <Workspace.Root
        activeFilePath={activeFilePath}
        onActiveFileChange={onActiveFileChange}
        readOnlyPaths={readOnlyPaths}
      >
        <WorkspaceEmptyGate
          empty={
            <Workspace.Empty
              actions={
                onCreateDirectory || addSkill ? (
                  <>
                    {onCreateDirectory ? (
                      <WorkspaceCreateDirectoryAction labeled onCreateDirectory={onCreateDirectory} />
                    ) : null}
                    {addSkill ? <WorkspaceAddSkillAction labeled {...addSkill} /> : null}
                  </>
                ) : undefined
              }
            />
          }
        >
          <Workspace.Panes>
            <Workspace.Aside>
              <Workspace.AsideHeader
                actions={
                  <>
                    {searchFiles || searchSkills ? <Workspace.SearchToggle /> : null}
                    {onCreateDirectory ? (
                      <WorkspaceCreateDirectoryAction onCreateDirectory={onCreateDirectory} />
                    ) : null}
                    {addSkill ? <WorkspaceAddSkillAction {...addSkill} /> : null}
                    {asideActions}
                  </>
                }
              >
                <Workspace.Search>
                  <Workspace.AsideTitle fileCount={fileCount} skillCount={skillCount} />
                </Workspace.Search>
              </Workspace.AsideHeader>
              <Workspace.AsideBody searchResults={<WorkspaceSearchHits files={searchFiles} skills={searchSkills} />}>
                <WorkspaceFileTree onDelete={onDelete} onCreateDirectory={onCreateDirectory} />
              </Workspace.AsideBody>
            </Workspace.Aside>
            <Workspace.ActiveFile>
              <Workspace.ActiveFileHeader>
                <Workspace.FilePath />
              </Workspace.ActiveFileHeader>
              <Workspace.ActiveFileContent>
                {activeFilePath ? <WorkspaceActiveFilePreview path={activeFilePath} /> : null}
              </Workspace.ActiveFileContent>
            </Workspace.ActiveFile>
          </Workspace.Panes>
        </WorkspaceEmptyGate>
      </Workspace.Root>
    </WorkspaceIdContext>
  );
}
