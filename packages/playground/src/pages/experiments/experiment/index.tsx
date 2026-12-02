import type { DatasetExperiment } from '@mastra/client-js';
import { DataPanel } from '@mastra/playground-ui/components/DataPanel';
import { useTraceQueryAvailable } from '@mastra/playground-ui/domains/capabilities';
import {
  DeleteExperimentDialog,
  ExperimentHeaderActions,
  ExperimentNotFound,
  ExperimentPageError,
  ExperimentPageLayout,
  ExperimentResultsBulkActions,
  ExperimentResultsList,
  ExperimentResultsSection,
  ExperimentResultsSectionSkeleton,
  ExperimentRunProgress,
} from '@mastra/playground-ui/domains/experiments';
import {
  useDatasetExperiment,
  useDatasetExperimentResults,
  useDatasetMutations,
  useExperiment,
  useScoresByExperimentId,
} from '@mastra/react/hooks/datasets';
import { useExperimentsItemUsage } from '@mastra/react/hooks/experiments';
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { useObservabilityStorageCapabilities } from '@/domains/configuration/hooks/use-observability-storage-capabilities';
import { ExperimentItemSidePanel } from '@/domains/experiments/components/experiment-item-side-panel';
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
  // Shared by the KPIs, the results and the item panel.
  const { data: scoresByItemId } = useScoresByExperimentId({
    experimentId: experiment.id,
    experimentStatus: experiment.status,
  });
  const usage = useExperimentsItemUsage({
    experiments: [{ id: experiment.id, status: experiment.status }],
    supportsMetrics,
  });
  const runUsage = usage.data[experiment.id];
  // Not loaded yet until the run's usage record arrives (the query only starts once metrics are known to be served).
  const isUsagePending = !runUsage && !usage.error;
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
          {results.isLoading ? (
            <ExperimentResultsSectionSkeleton supportsMetrics={supportsMetrics} />
          ) : (
            <ExperimentResultsSection
              results={loadedResults}
              selectedIds={selection.selectedIds}
              onToggleSelect={selection.toggleSelect}
              onToggleSelectAll={selection.toggleSelectAll}
              supportsMetrics={supportsMetrics}
              scoresByItemId={scoresByItemId}
              usage={result =>
                isUsagePending ? (
                  <ExperimentResultsList.UsageSkeleton resultId={result.id} />
                ) : (
                  <ExperimentResultsList.Usage
                    resultId={result.id}
                    usage={result.traceId ? runUsage?.traces[result.traceId] : undefined}
                  />
                )
              }
            >
              {results.isFetchingNextPage && <ExperimentResultsList.LoadingMore />}
              {results.hasNextPage && !results.isFetchingNextPage && (
                <ExperimentResultsList.NextPage setEndOfListElement={results.setEndOfListElement} />
              )}
            </ExperimentResultsSection>
          )}
        </div>
      </div>

      {/* Item detail in the route side panel (drawer on mobile); the `items/:itemId` child route only carries the selected item. */}
      <ExperimentItemSidePanel
        withFeedback={traceQuery.enabled}
        fallback={results.isLoading || results.hasNextPage ? <DataPanel.LoadingData /> : <UnloadedResult />}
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

/** Loads the experiment (its id resolves its dataset first) and picks what the page shows for each state. */
function ExperimentRoute({ experimentId }: { experimentId: string }) {
  const resolved = useExperiment({ experimentId });
  const datasetId = resolved.data?.datasetId ?? undefined;
  const experiment = useDatasetExperiment({
    datasetId: datasetId ?? '',
    experimentId,
    queryOptions: { enabled: datasetId !== undefined },
  });
  const breadcrumbs = <PageBreadcrumbs crumbs={crumbs} />;
  const error = resolved.error ?? experiment.error;

  // Nothing until the experiment is known, so the page doesn't shift on a fast load.
  if (resolved.isLoading || experiment.isLoading) return null;
  if (error) {
    return (
      <ExperimentPageLayout breadcrumbs={breadcrumbs}>
        <h1 className="sr-only">Experiment</h1>
        <ExperimentPageError error={error} experimentId={experimentId} experimentsHref="/experiments" />
      </ExperimentPageLayout>
    );
  }
  // The experiment has no dataset (orphaned by dataset deletion), or the fetch resolved empty.
  if (!datasetId || !experiment.data) {
    return (
      <ExperimentPageLayout breadcrumbs={breadcrumbs}>
        <h1 className="sr-only">Experiment</h1>
        <ExperimentNotFound experimentId={experimentId} experimentsHref="/experiments" />
      </ExperimentPageLayout>
    );
  }
  return <LoadedExperimentPage experiment={experiment.data} datasetId={datasetId} />;
}

function ExperimentPage() {
  const { experimentId } = useParams<{ experimentId: string }>();
  if (!experimentId) return null;
  return <ExperimentRoute experimentId={experimentId} />;
}

export { ExperimentPage };
export default ExperimentPage;
