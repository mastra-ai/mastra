import {
  useWorkspaceViewerState,
  WorkspaceBranchSkeleton,
  WorkspaceViewer,
} from '@mastra/playground-ui/domains/factory';
import type { WorkspacePanelPage, WorkspaceViewerRenderer } from '@mastra/playground-ui/domains/factory';
import { useWorkspaceViewer } from '@mastra/react/hooks/factory';
import { memo } from 'react';

import { useFactoryQuery } from '../../../../hooks/useFactories';
import { useUserSessionQuery } from '../../../../hooks/useWorkspaces';
import { RecreateSandboxAction } from './RecreateSandboxAction';
import { WorkspaceUnavailable } from './WorkspaceUnavailable';

export interface SessionWorkspaceProps extends Pick<
  Parameters<WorkspaceViewerRenderer>[0],
  'visible' | 'onSizeChange'
> {
  workspacePath: string;
  readsChanges: boolean;
  page?: WorkspacePanelPage;
  factoryProjectId?: string;
  sessionId?: string;
}

/**
 * The shared workspace viewer over Factory's own data and sandbox controls.
 * Memoized: the panel around it renders again with every piece of the transcript that streams in.
 */
export const SessionWorkspace = memo(function SessionWorkspace({
  workspacePath,
  visible,
  readsChanges,
  onSizeChange,
  page,
  factoryProjectId,
  sessionId,
}: SessionWorkspaceProps) {
  const session = useUserSessionQuery(sessionId);
  const factory = useFactoryQuery(factoryProjectId);
  const state = useWorkspaceViewerState({ visible, readsChanges, onSizeChange });
  const data = useWorkspaceViewer(workspacePath, state.needs);
  const capabilities = session.data?.capabilities;

  return (
    <WorkspaceViewer
      state={state}
      data={data}
      page={page}
      branch={session.data}
      branchPlaceholder={session.isLoading ? <WorkspaceBranchSkeleton /> : undefined}
      repositoryProviders={
        factory.data &&
        Object.fromEntries(factory.data.repositories.map(({ slug, provider }) => [slug.toLowerCase(), provider]))
      }
      unavailable={reason => (
        <WorkspaceUnavailable workspacePath={workspacePath} reason={reason} onAction={state.actions.readChanges} />
      )}
      sandboxAction={
        capabilities?.recreateSandbox === true && sessionId
          ? changes => (
              <RecreateSandboxAction
                target={{ sessionId, factoryId: factoryProjectId, workspacePath }}
                canRestart={capabilities.restartSandbox === true}
                changes={changes}
              />
            )
          : undefined
      }
    />
  );
});
