import type { DatasetRecord } from '@mastra/client-js';
import type { ReactNode, SyntheticEvent } from 'react';
import { useRef } from 'react';
import { DatasetCells } from './dataset-cells';
import type { DatasetsListRowProps } from './datasets-list-context';
import { DataList } from '@/ds/components/DataList';
import { useLinkComponent } from '@/lib/framework';

/**
 * The wrapper owns focus, roving and activation so the whole row navigates; the link and the summary's own
 * link stop propagation to avoid a double activation.
 */
export function DatasetsListNavigatingRow({
  dataset,
  rowProps,
  summary,
}: {
  dataset: DatasetRecord;
  rowProps: DatasetsListRowProps;
  summary: ReactNode;
}) {
  const { paths, Link } = useLinkComponent();
  const linkRef = useRef<HTMLAnchorElement>(null);

  return (
    <DataList.RowWrapper {...rowProps} onSelectRow={() => linkRef.current?.click()}>
      <DataList.RowLink
        ref={linkRef}
        colEnd={-2}
        to={paths.datasetLink(dataset.id)}
        LinkComponent={Link}
        tabIndex={-1}
        onClick={stopPropagation}
      >
        <DatasetCells dataset={dataset} />
      </DataList.RowLink>
      {summary}
    </DataList.RowWrapper>
  );
}

const stopPropagation = (event: SyntheticEvent) => event.stopPropagation();
