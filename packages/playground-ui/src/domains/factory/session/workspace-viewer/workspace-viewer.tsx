import type { WorkspaceChanges } from '@mastra/client-js';
import type { WorkspaceRead, WorkspaceViewerData } from '@mastra/react/hooks/factory';
import type { ReactNode } from 'react';

import type { WorkspacePanelPage, WorkspaceSlot } from '../frame/workspace-panel-context';
import type { WorkspaceChangesSummary } from '../frame/workspace-section/changes-overview';
import { WorkspaceSection } from '../frame/workspace-section/workspace-section';
import type { WorkspaceBranch } from '../frame/workspace-section/workspace-section';
import { PanelFrame } from '../panel-frame';
import { SidePanels } from '../panel-stack';
import { overviewClass } from '../session-layout';
import { PanelSubject } from '../session-panel';
import type { RepositoryProviders } from './changes/tree/change-tree';
import { unreadableRepositories } from './changes/unreadable-repositories';
import { Explorer } from './explorer';
import { useAgentBusy, useAgentEditing } from './live-edit/use-agent-edit';
import type { UnavailableRenderer } from './unavailable-renderer';
import type { WorkspaceViewerState } from './use-workspace-viewer-state';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';
import { IconArrowRotateCounterClockwise } from '@/ds/icons/central/IconArrowRotateCounterClockwise';

export interface WorkspaceViewerProps {
  /** `useWorkspaceViewerState`. */
  state: WorkspaceViewerState;
  /** `useWorkspaceViewer` from `@mastra/react`, given `state.needs`. */
  data: WorkspaceViewerData;
  /** What the panel shows of the card or thread; the renderer's own `panel.page`. */
  page?: WorkspacePanelPage;
  branch?: Pick<WorkspaceBranch, 'branch' | 'baseBranch'>;
  /** Shown in place of a branch still being read: `WorkspaceBranchSkeleton`. */
  branchPlaceholder?: ReactNode;
  repositoryProviders?: RepositoryProviders;
  unavailable: UnavailableRenderer;
  /** A control beside the branch for the sandbox behind it, given what its changes are known to be. */
  sandboxAction?: (changes: WorkspaceRead<WorkspaceChanges>) => ReactNode;
}

function FailedRead({ message, refreshing, onRetry }: { message: string; refreshing: boolean; onRetry: () => void }) {
  return (
    <div className="flex min-w-0 flex-col items-start gap-2">
      <Txt as="span" variant="caption" tone="destructive" wrap="anywhere">
        {message}
      </Txt>
      <Button size="sm" icon={<IconArrowRotateCounterClockwise />} loading={refreshing} onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

/** When only git failed, the files can still be read; for any other reason nothing can. */
const onlyGitFailed = ({ reason, repositories }: WorkspaceChanges) =>
  reason === 'unreadable' || Boolean(repositories?.length);

function changesSummary(
  changes: WorkspaceRead<WorkspaceChanges>,
  { busy, unavailable, onRetry }: { busy: boolean; unavailable: UnavailableRenderer; onRetry: () => void },
): WorkspaceChangesSummary {
  if (changes.status === 'idle') return { state: 'unread' };
  if (changes.status === 'pending') return { state: 'loading' };
  // An agent at work types its edits into the open file whether or not the sandbox answers.
  if (changes.status === 'failed') {
    if (busy) return { state: 'files-only' };
    return {
      state: 'unreachable',
      notice: <FailedRead message={changes.message} refreshing={changes.refreshing} onRetry={onRetry} />,
    };
  }
  const { value } = changes;
  if (!value.available) {
    if (busy || onlyGitFailed(value)) return { state: 'files-only' };
    return { state: 'unreachable', notice: unavailable(value.reason) };
  }
  return {
    state: 'read',
    stats: {
      files: value.changes,
      additions: value.additions,
      deletions: value.deletions,
      repositories: value.repositories && {
        total: value.repositories.length,
        changed: value.repositories.filter(repository => repository.changes.length > 0).length,
        unreadable: unreadableRepositories(value).length,
      },
    },
  };
}

const hasNoChanges = (summary: WorkspaceChangesSummary) =>
  summary.state === 'read' && summary.stats.files.length === 0 && !summary.stats.repositories?.unreadable;

const hasNoDiffs = (summary: WorkspaceChangesSummary) => summary.state === 'files-only' || hasNoChanges(summary);

/**
 * A session's workspace in the side panel: the page's own cards with the branch under them, then the files and
 * what changed in them, live as the agent edits. It reads nothing itself, so any host that serves the workspace
 * routes can draw it; what differs between hosts (their sandbox) comes in as `unavailable` and `sandboxAction`.
 */
export function WorkspaceViewer({
  state,
  data,
  page,
  branch,
  branchPlaceholder,
  repositoryProviders,
  unavailable,
  sandboxAction,
}: WorkspaceViewerProps) {
  const { view, returned, actions } = state;
  const busy = useAgentBusy();
  const editing = useAgentEditing();
  const inOverview = view === 'overview';
  const subject = page?.subject ?? (lead => <PanelSubject lead={lead} />);
  const retry = () => {
    actions.readChanges();
    data.refresh();
  };
  const summary = changesSummary(data.changes, { busy, unavailable, onRetry: retry });

  const open = () => {
    if (summary.state === 'unread') return actions.readChanges();
    // An edit under way is worth watching; otherwise what changed is, if anything.
    actions.openWorkspace(editing || hasNoDiffs(summary) ? 'files' : 'changes');
  };
  const workspace: WorkspaceSlot = ({ repository } = {}) => (
    <WorkspaceSection
      workspace={branch && { ...branch, repository }}
      branchPlaceholder={branchPlaceholder}
      changes={summary}
      onOpen={open}
      autoFocus={returned}
      action={sandboxAction?.(data.changes)}
    />
  );
  // The page's cards stay mounted behind the workspace, so they come back as they were left; the branch remounts,
  // which hands focus back to the button that opened the workspace.
  const slot: WorkspaceSlot = inOverview ? workspace : () => null;

  return (
    <>
      {inOverview ? (
        <PanelFrame subject={subject(undefined)}>
          {page ? <div className={overviewClass}>{page.overview()}</div> : null}
        </PanelFrame>
      ) : (
        <Explorer
          state={state}
          data={data}
          subject={subject}
          agentName={page?.agentName}
          repositoryProviders={repositoryProviders}
          unavailable={unavailable}
        />
      )}
      <SidePanels>{page?.panels ? page.panels(slot) : slot()}</SidePanels>
    </>
  );
}
