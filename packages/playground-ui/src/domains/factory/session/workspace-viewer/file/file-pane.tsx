import type { WorkspaceViewerData } from '@mastra/react/hooks/factory';

import { CenteredNote } from '../centered';
import { FollowPill } from '../follow-pill';
import type { WorkspaceAgentEdit } from '../live-edit/use-agent-edit';
import { useLiveEdit } from '../live-edit/use-live-edit';
import type { WorkspaceViewerState } from '../use-workspace-viewer-state';
import { FileView } from './file-view';

/** The file on screen with the agent's edit in it, and following the agent while it works. */
export function FilePane({
  state,
  data: { file, patches },
  agent,
  agentName,
}: {
  state: WorkspaceViewerState;
  data: WorkspaceViewerData;
  agent: WorkspaceAgentEdit;
  agentName?: string;
}) {
  const { filePath, following, actions } = state;
  const liveEdit = useLiveEdit(
    filePath !== undefined && agent.path === filePath ? agent.edit : undefined,
    file.status === 'ready' ? file.readAt : undefined,
  );
  const follows = following && agent.busy;
  const diffs = patches.status === 'ready' ? patches.value.patches : {};
  return (
    <>
      {filePath === undefined ? (
        <CenteredNote>{follows ? 'Files show here as they are edited' : 'No file open'}</CenteredNote>
      ) : (
        <FileView
          path={filePath}
          file={file}
          patch={Object.hasOwn(diffs, filePath) ? diffs[filePath] : undefined}
          liveEdit={liveEdit}
          following={follows}
          onScrollByHand={() => {
            if (following) actions.setFollowing(false);
          }}
        />
      )}
      {agent.busy ? (
        <FollowPill agentName={agentName} following={following} onFollowingChange={actions.setFollowing} />
      ) : null}
    </>
  );
}
