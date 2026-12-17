import type { DatasetRecord } from '@mastra/client-js';
import { DataList } from '@/ds/components/DataList';
import { Txt } from '@/ds/components/Txt';

/** The Experiments cell while the host loads the experiments. */
export function DatasetsListExperimentsSummarySkeleton({ dataset }: { dataset: DatasetRecord }) {
  return (
    <DataList.Cell>
      <Txt as="span" variant="caption" tone="muted" aria-label={`Loading experiment summary for ${dataset.name}`}>
        …
      </Txt>
    </DataList.Cell>
  );
}
