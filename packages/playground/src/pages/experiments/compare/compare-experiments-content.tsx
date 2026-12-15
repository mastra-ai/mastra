import { Txt } from '@mastra/playground-ui/components/Txt';
import { is404NotFoundError } from '@mastra/playground-ui/utils/errors';
import { useDatasetExperimentsQueries } from '@mastra/react/hooks/datasets';
import { useMemo } from 'react';
import { useSearchParams } from 'react-router';
import { ExperimentIdLink } from './experiment-id-link';
import { StudioLoadErrorState } from '@/domains/auth/components/studio-load-error-state';
import { StudioExperimentsComparison } from '@/domains/experiments/components/comparison/studio-experiments-comparison';

function ExperimentIdLinks({ experimentIds }: { experimentIds: string[] }) {
  return experimentIds.map((id, index) => (
    <span key={id} className="flex items-center gap-2">
      {index > 0 && index === experimentIds.length - 1 && 'and'}
      <span className="flex items-center">
        <ExperimentIdLink experimentId={id} />
        {index < experimentIds.length - 2 && ','}
      </span>
    </span>
  ));
}

export function CompareExperimentsContent({
  datasetId,
  baselineId,
  contenderIds,
}: {
  datasetId: string;
  baselineId: string;
  contenderIds: string[];
}) {
  const [, setSearchParams] = useSearchParams();
  const experimentIds = useMemo(() => [baselineId, ...contenderIds], [baselineId, contenderIds]);
  // Fetch each experiment by id: the global list is paginated and may not contain them.
  // The server 404s when an experiment does not belong to `datasetId`, which enforces same-dataset comparison.
  const { data: experimentsById, isLoading, error } = useDatasetExperimentsQueries({ datasetId, experimentIds });

  const setBaseline = (experimentId: string) => {
    const params = new URLSearchParams({ dataset: datasetId, baseline: experimentId });
    for (const id of experimentIds) {
      if (id !== experimentId) params.append('contender', id);
    }
    setSearchParams(params);
  };

  if (error && !is404NotFoundError(error)) {
    return (
      <>
        <Txt as="h1" variant="heading" className="sr-only">
          Compare
        </Txt>
        <StudioLoadErrorState
          title="Failed to load experiments"
          error={error}
          resource="experiments"
          art="experiments"
        />
      </>
    );
  }

  // 404 (or no data): an experiment does not exist or belongs to another dataset.
  if (!isLoading && (error || experimentIds.some(id => !experimentsById[id]))) {
    return (
      <>
        <Txt as="h1" variant="heading" className="sr-only">
          Compare
        </Txt>
        <div className="grid h-full min-w-min content-start items-start overflow-x-auto overflow-y-auto">
          <div className="py-6 text-center text-muted-foreground">
            <Txt as="p">Experiments must belong to the same dataset ({datasetId}) to be compared.</Txt>
            <Txt className="mt-2">
              <span className="flex items-center justify-center gap-2">
                One of
                <ExperimentIdLinks experimentIds={experimentIds} />
                was not found in it.
              </span>
            </Txt>
          </div>
        </div>
      </>
    );
  }

  // The single scroller of the comparison, on both axes, so the table's sticky titles pin to it.
  return (
    <div className="h-full overflow-auto">
      <div className="grid w-full content-start">
        <Txt as="h1" variant="heading" className="sr-only">
          Experiments comparison
        </Txt>
        <StudioExperimentsComparison
          datasetId={datasetId}
          baselineId={baselineId}
          contenderIds={contenderIds}
          onSetBaseline={setBaseline}
        />
      </div>
    </div>
  );
}
