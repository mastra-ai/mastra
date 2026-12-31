import { DatasetVersionsHeaderFrame } from './dataset-versions-header-frame';
import { TextAndIcon } from '@/ds/components/Text';
import { IconHistory } from '@/ds/icons/central/IconHistory';

export interface DatasetVersionsHeaderProps {
  /** Names the compared dataset. */
  datasetName: string;
  /** How many versions are compared. */
  versionCount: number;
  /** Where "Back to dataset" goes. */
  datasetHref: string;
}

/** Says which dataset's versions are compared. */
export function DatasetVersionsHeader({ datasetName, versionCount, datasetHref }: DatasetVersionsHeaderProps) {
  return (
    <DatasetVersionsHeaderFrame
      datasetHref={datasetHref}
      description={
        <TextAndIcon>
          <IconHistory /> Comparing {versionCount} versions of {datasetName}
        </TextAndIcon>
      }
    />
  );
}
