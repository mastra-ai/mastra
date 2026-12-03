import type { ReactNode } from 'react';
import { Button } from '@/ds/components/Button';
import { MainHeader } from '@/ds/components/MainHeader';
import { SkeletonText } from '@/ds/components/Skeleton';
import { TextAndIcon } from '@/ds/components/Text';
import { IconArrowLeft } from '@/ds/icons/central/IconArrowLeft';
import { IconHistory } from '@/ds/icons/central/IconHistory';
import { IconLaw } from '@/ds/icons/central/IconLaw';
import { useLinkComponent } from '@/lib/framework';

export interface DatasetVersionsHeaderProps {
  /** Names the compared dataset. */
  datasetName: string;
  /** How many versions are compared. */
  versionCount: number;
  /** Where "Back to dataset" goes. */
  datasetHref: string;
}

function DatasetVersionsHeaderFrame({ description, datasetHref }: { description: ReactNode; datasetHref: string }) {
  const { Link } = useLinkComponent();
  return (
    <MainHeader>
      <MainHeader.Column>
        <MainHeader.Title>
          <IconLaw /> Compare Dataset Versions
        </MainHeader.Title>
        <MainHeader.Description>{description}</MainHeader.Description>
      </MainHeader.Column>
      <MainHeader.Column>
        <Button render={<Link href={datasetHref} />} icon={<IconArrowLeft />}>
          Back to dataset
        </Button>
      </MainHeader.Column>
    </MainHeader>
  );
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

/** The header while the host loads the dataset. */
export const DatasetVersionsHeaderSkeleton = ({ datasetHref }: Pick<DatasetVersionsHeaderProps, 'datasetHref'>) => (
  <DatasetVersionsHeaderFrame datasetHref={datasetHref} description={<SkeletonText className="w-56" />} />
);
