import type { DatasetExperimentResult } from '@mastra/client-js';
import { toast } from '@mastra/playground-ui/utils/toast';
import { useDatasetMutations } from '@mastra/react/hooks/datasets';
import { useCallback, useState } from 'react';

const resultCount = (count: number) => `${count} result${count > 1 ? 's' : ''}`;

type UseAddTagToResultsArgs = {
  datasetId: string;
  experimentId: string;
};

/**
 * Applies a tag to a batch of experiment results (union with each result's
 * existing tags). Results that already carry the tag are skipped; individual
 * failures do not stop the remaining updates, and a toast says how many failed.
 */
export function useAddTagToResults({ datasetId, experimentId }: UseAddTagToResultsArgs) {
  const [isPending, setIsPending] = useState(false);
  const { updateExperimentResult } = useDatasetMutations();

  const addTag = useCallback(
    async (tag: string, results: DatasetExperimentResult[]) => {
      const targets = results.filter(r => !(r.tags ?? []).includes(tag));
      if (isPending || targets.length === 0) return;

      setIsPending(true);
      let added = 0;
      try {
        const outcomes = await Promise.allSettled(
          targets.map(result =>
            updateExperimentResult.mutateAsync({
              datasetId,
              experimentId,
              resultId: result.id,
              tags: [...(result.tags ?? []), tag],
            }),
          ),
        );
        added = outcomes.filter(o => o.status === 'fulfilled').length;
      } finally {
        setIsPending(false);
      }

      const failed = targets.length - added;
      if (added > 0) toast(`Tag "${tag}" added to ${resultCount(added)}`);
      if (failed > 0) toast.error(`Could not add tag "${tag}" to ${resultCount(failed)}`);
    },
    [datasetId, experimentId, isPending, updateExperimentResult],
  );

  return { addTag, isPending };
}
