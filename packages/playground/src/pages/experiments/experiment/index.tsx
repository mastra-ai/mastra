import type { DatasetExperiment } from '@mastra/client-js';
import { Button } from '@mastra/playground-ui/components/Button';
import { DataPanel } from '@mastra/playground-ui/components/DataPanel';
import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import {
  DeleteExperimentDialog,
  ExperimentHeaderActions,
  ExperimentKpis,
  ExperimentNotFound,
  ExperimentPageError,
  ExperimentPageLayout,
  ExperimentResultsBulkActions,
  ExperimentRunProgress,
  durationColumn,
  inputColumn,
  itemIdColumn,
  ExperimentResultsListSkeleton,
} from '@mastra/playground-ui/domains/experiments';
import { IconDotGrid1x3Vertical } from '@mastra/playground-ui/icons/central/IconDotGrid1x3Vertical';
import { IconPlay } from '@mastra/playground-ui/icons/central/IconPlay';
import { useTraceQueryAvailable } from '@mastra/react/hooks/capabilities';
import {
  useDatasetExperiment,
  useDatasetExperimentResults,
  useDatasetMutations,
  useExperiment,
} from '@mastra/react/hooks/datasets';
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { useObservabilityStorageCapabilities } from '@/domains/configuration/hooks/use-observability-storage-capabilities';
import { ExperimentItemSidePanel } from '@/domains/experiments/components/experiment-item-side-panel';
import { ExperimentResults } from '@/domains/experiments/components/experiment-page/experiment-results';
import { ExperimentRunKpis } from '@/domains/experiments/components/experiment-page/experiment-run-kpis';
import { UnloadedResult } from '@/domains/experiments/components/experiment-page/unloaded-result';
import { RerunExperimentButton } from '@/domains/experiments/components/rerun-experiment-button';
import { ExperimentRouteItemPanelProvider } from '@/domains/experiments/context/experiment-route-item-panel-provider';
import {
  ExperimentCrumb,
  ExperimentCrumbItemCount,
  ExperimentCrumbStatusIcon,
} from '@/domains/experiments/experiment-crumb';
import { useExperimentResultsSelection } from '@/domains/experiments/hooks/use-experiment-results-selection';
import { useRenameExperiment } from '@/domains/experiments/hooks/use-rename-experiment';
import { navCrumb } from '@/domains/navigation/crumbs';
import type { CrumbDef } from '@/domains/navigation/crumbs';

// The selected item shows in the side panel, so it gets no crumb of its own.
const crumbs: CrumbDef[] = [
  navCrumb('/experiments'),
  { id: 'experiment', Component: ExperimentCrumb, icon: ExperimentCrumbStatusIcon, Action: ExperimentCrumbItemCount },
];

const isSettled = (experiment: DatasetExperiment) =>
  experiment.status === 'completed' || experiment.status === 'failed';

/** The results of a settled run, with the bulk actions and the item panel that act on them. */
function SettledExperimentBody({ experiment, datasetId }: { experiment: DatasetExperiment; datasetId: string }) {
  const traceQuery = useTraceQueryAvailable();
  const { supportsMetrics } = useObservabilityStorageCapabilities();
  const results = useDatasetExperimentResults({
    datasetId,
    experimentId: experiment.id,
    experimentStatus: experiment.status,
  });
  const loadedResults = results.data ?? [];
  const selection = useExperimentResultsSelection({ datasetId, experimentId: experiment.id, results: loadedResults });

  return (
    <ExperimentRouteItemPanelProvider
      experimentId={experiment.id}
      datasetId={datasetId}
      experimentStatus={experiment.status}
      results={loadedResults}
    >
      <div className="grid content-start gap-6">
        <ExperimentRunKpis experiment={experiment} supportsMetrics={supportsMetrics} />
        <div className="grid content-start gap-1">
          <ExperimentResultsBulkActions
            selectedResults={selection.selectedResults}
            onClearSelection={selection.clearSelection}
            onRequestReview={selection.flagSelectedForReview}
            onAddTag={selection.addTagToSelected}
            tagVocabulary={selection.tagVocabulary}
          />
          <ExperimentResults experiment={experiment} results={results} selection={selection} />
        </div>
      </div>

      {/* Item detail in the route side panel (drawer on mobile); the `items/:itemId` child route only carries the selected item. */}
      <ExperimentItemSidePanel
        withFeedback={traceQuery.enabled}
        fallback={results.isPending || results.hasNextPage ? <DataPanel.LoadingData /> : <UnloadedResult />}
      />
    </ExperimentRouteItemPanelProvider>
  );
}

/** The page once the experiment has loaded: its actions, then its progress or, once settled, its results. */
function LoadedExperimentPage({ experiment, datasetId }: { experiment: DatasetExperiment; datasetId: string }) {
  const navigate = useNavigate();
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const { deleteExperiment } = useDatasetMutations();
  const renameHandlerFor = useRenameExperiment();

  return (
    <div className="h-full">
      <ExperimentPageLayout
        breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}
        headerActions={
          <ExperimentHeaderActions
            experiment={experiment}
            rerunSlot={<RerunExperimentButton experiment={experiment} />}
            onRename={renameHandlerFor(experiment)}
            onDeleteClick={() => setDeleteDialogOpen(true)}
          />
        }
      >
        <h1 className="sr-only">{experiment.id}</h1>
        {isSettled(experiment) ? (
          <SettledExperimentBody experiment={experiment} datasetId={datasetId} />
        ) : (
          <ExperimentRunProgress experiment={experiment} />
        )}
      </ExperimentPageLayout>

      <DeleteExperimentDialog
        open={deleteDialogOpen}
        onOpenChange={setDeleteDialogOpen}
        experimentId={experiment.id}
        experimentName={experiment.name ?? undefined}
        onDelete={async () => {
          await deleteExperiment.mutateAsync(experiment.id);
        }}
        onSuccess={() => navigate('/experiments')}
      />
    </div>
  );
}

/**
 * The page while the experiment loads: its actions, headline cards and results list in place, as for a settled
 * run (most runs a person opens have finished).
 */
function ExperimentPageSkeleton() {
  const { supportsMetrics } = useObservabilityStorageCapabilities();
  return (
    <ExperimentPageLayout
      breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}
      headerActions={
        <>
          <Button variant="primary" size="sm" disabled icon={<IconPlay />}>
            Rerun
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label="Experiment actions menu" disabled>
            <IconDotGrid1x3Vertical />
          </Button>
        </>
      }
    >
      <h1 className="sr-only">Experiment</h1>
      <div className="grid content-start gap-6">
        <ExperimentKpis>
          {supportsMetrics && <ExperimentKpis.CostSkeleton />}
          <ExperimentKpis.RunDurationSkeleton />
          {supportsMetrics && <ExperimentKpis.TokensSkeleton />}
          <ExperimentKpis.AvgScoreSkeleton />
        </ExperimentKpis>
        <ExperimentResultsListSkeleton columns={[itemIdColumn(), inputColumn(), durationColumn()]} selectable />
      </div>
    </ExperimentPageLayout>
  );
}

function ExperimentPageErrorView({ error, experimentId }: { error: unknown; experimentId: string }) {
  return (
    <ExperimentPageLayout breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}>
      <h1 className="sr-only">Experiment</h1>
      <ExperimentPageError
        error={error}
        experimentId={experimentId}
        experimentsHref="/experiments"
        sessionExpired={<SessionExpired />}
      />
    </ExperimentPageLayout>
  );
}

function ExperimentNotFoundView({ experimentId }: { experimentId: string }) {
  return (
    <ExperimentPageLayout breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}>
      <h1 className="sr-only">Experiment</h1>
      <ExperimentNotFound experimentId={experimentId} experimentsHref="/experiments" />
    </ExperimentPageLayout>
  );
}

/** Loads the experiment within its dataset and picks what the page shows for each state. */
function DatasetExperimentRoute({ datasetId, experimentId }: { datasetId: string; experimentId: string }) {
  const experiment = useDatasetExperiment({ datasetId, experimentId });

  if (experiment.isPending) return <ExperimentPageSkeleton />;
  if (experiment.error && !experiment.data) {
    return <ExperimentPageErrorView error={experiment.error} experimentId={experimentId} />;
  }
  if (!experiment.data) return <ExperimentNotFoundView experimentId={experimentId} />;
  return <LoadedExperimentPage experiment={experiment.data} datasetId={datasetId} />;
}

/** Resolves the experiment's dataset from its id, then loads the experiment within it. */
function ExperimentRoute({ experimentId }: { experimentId: string }) {
  const resolved = useExperiment({ experimentId });

  if (resolved.isPending) return <ExperimentPageSkeleton />;
  if (resolved.error && !resolved.data)
    return <ExperimentPageErrorView error={resolved.error} experimentId={experimentId} />;
  // The experiment has no dataset (orphaned by dataset deletion), or the fetch resolved empty.
  const datasetId = resolved.data?.datasetId;
  if (!datasetId) return <ExperimentNotFoundView experimentId={experimentId} />;
  return <DatasetExperimentRoute datasetId={datasetId} experimentId={experimentId} />;
}

function ExperimentPage() {
  const { experimentId } = useParams<{ experimentId: string }>();
  if (!experimentId) return null;
  return <ExperimentRoute experimentId={experimentId} />;
}

export { ExperimentPage };
export default ExperimentPage;
