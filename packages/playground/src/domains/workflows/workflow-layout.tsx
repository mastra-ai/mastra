import { ErrorBoundary } from '@mastra/playground-ui/components/ErrorBoundary';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { Skeleton } from '@mastra/playground-ui/components/Skeleton';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useEntityRequestContext } from '@mastra/playground-ui/domains/request-context/hooks/use-entity-request-context';
import { WorkflowLayout as WorkflowLayoutUI } from '@mastra/playground-ui/domains/workflows/components/workflow-layout';
import { PlaygroundWorkflowRunProvider } from '@mastra/playground-ui/domains/workflows/context/playground-workflow-run-provider';
import { WorkflowSelectedStepProvider } from '@mastra/playground-ui/domains/workflows/context/workflow-selected-step-context';
import { WorkflowStepDetailProvider } from '@mastra/playground-ui/domains/workflows/context/workflow-step-detail-provider';
import { KeyboardScope } from '@mastra/playground-ui/keyboard/keyboard-shortcuts-context';
import { useKeydown } from '@mastra/playground-ui/keyboard/use-keydown';
import { useWorkflow } from '@mastra/react/hooks/workflows';
import { useMatch, useNavigate, useParams } from 'react-router';
import { WorkflowSidePanel } from './components/workflow-side-panel/workflow-side-panel';
import { WorkflowRunCopyAction, WorkflowRunCrumb } from './workflow-crumbs';
import { WorkflowHeader } from './workflow-header';
import { WorkflowLoadErrorToast } from './workflow-load-error-toast';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { useHasObservability } from '@/domains/configuration/hooks/use-has-observability';
import { navCrumb, workflowCrumb } from '@/domains/navigation/crumbs';
import type { CrumbDef } from '@/domains/navigation/crumbs';
import { WorkflowPageTabs } from '@/domains/workflows/components/workflow-page-tabs';
import type { WorkflowPageTab } from '@/domains/workflows/components/workflow-page-tabs';

export const WorkflowLayout = ({ children }: { children: React.ReactNode }) => {
  const { workflowId, runId } = useParams();
  return (
    <ErrorBoundary
      resetKeys={[workflowId, runId]}
      title="Unable to display this workflow"
      description="The workflow data could not be displayed. Try again or open another workflow."
    >
      <WorkflowRoute>{children}</WorkflowRoute>
    </ErrorBoundary>
  );
};

const isWorkflowPageTab = (segment: string | undefined): segment is WorkflowPageTab =>
  segment === 'graph' || segment === 'traces' || segment === 'schedules';

/** Shadows the global "go to" sequences with workflow-scoped targets while a workflow page is mounted. */
const WorkflowShortcuts = ({ workflowId }: { workflowId: string }) => {
  const navigate = useNavigate();
  useKeydown({ 'g$+t': () => navigate(`/workflows/${encodeURIComponent(workflowId)}/traces`) });
  return null;
};

function WorkflowRoute({ children }: { children: React.ReactNode }) {
  const { workflowId, runId } = useParams();
  // Match the child segment rather than searching the pathname, so a workflow whose id is
  // itself "traces" or "schedules" doesn't get the wrong tab highlighted.
  const tabMatch = useMatch('/workflows/:workflowId/:tab/*');
  const {
    data: workflow,
    isPending: isWorkflowPending,
    error: workflowError,
  } = useWorkflow({
    workflowId: workflowId,
    requestContext: useEntityRequestContext('workflow', workflowId!)[0],
    queryOptions: { enabled: Boolean(workflowId) },
  });
  const { hasObservability } = useHasObservability();

  const activeTab: WorkflowPageTab | 'none' = isWorkflowPageTab(tabMatch?.params.tab) ? tabMatch.params.tab : 'none';
  const crumbs: CrumbDef[] = [
    navCrumb('/workflows'),
    // The `to` link only renders on the nested graph/:runId route.
    runId ? { ...workflowCrumb, to: `/workflows/${encodeURIComponent(workflowId ?? '')}/graph` } : workflowCrumb,
    ...(runId ? [{ id: 'workflow-run', Component: WorkflowRunCrumb, Action: WorkflowRunCopyAction }] : []),
  ];

  if (!workflowId) {
    return (
      <PageLayout variant="page" breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}>
        <h1 className="sr-only">{workflowId}</h1>
        <div className="flex h-full flex-col items-center justify-center">
          <Txt variant="body" tone="ink" align="center">
            No workflow ID provided
          </Txt>
        </div>
      </PageLayout>
    );
  }

  if (isWorkflowPending && activeTab === 'graph') {
    return (
      <PageLayout variant="page" breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}>
        <h1 className="sr-only">{workflowId}</h1>
        <Skeleton className="h-full" />
      </PageLayout>
    );
  }

  // The panel needs the workflow: when its details fail to load, the graph shows without it.
  const sidePanel = workflow ? (
    <WorkflowSidePanel workflowId={workflowId} workflow={workflow} runId={runId} />
  ) : undefined;

  const page = (content: React.ReactNode) => (
    <PageLayout
      variant="page"
      body="fixed"
      breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}
      headerActions={<WorkflowHeader />}
    >
      <h1 className="sr-only">{workflowId}</h1>
      <div className="grid h-full min-h-0 grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)]">
        <WorkflowPageTabs workflowId={workflowId} activeTab={activeTab} showObservability={hasObservability} />
        {content}
      </div>
    </PageLayout>
  );

  return (
    <KeyboardScope>
      <WorkflowShortcuts workflowId={workflowId} />
      {activeTab === 'graph' ? (
        <WorkflowStepDetailProvider key={workflowId}>
          <PlaygroundWorkflowRunProvider workflowId={workflowId} initialRunId={runId}>
            <WorkflowSelectedStepProvider>
              {workflowError && !workflow && <WorkflowLoadErrorToast error={workflowError} />}
              {page(<WorkflowLayoutUI leftSlot={sidePanel}>{children}</WorkflowLayoutUI>)}
            </WorkflowSelectedStepProvider>
          </PlaygroundWorkflowRunProvider>
        </WorkflowStepDetailProvider>
      ) : (
        page(children)
      )}
    </KeyboardScope>
  );
}
