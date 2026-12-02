import type { ReactNode } from 'react';
import { Button } from '@/ds/components/Button';
import { Column, Columns } from '@/ds/components/Columns';
import { MainHeader } from '@/ds/components/MainHeader';
import { PageLayout } from '@/ds/components/PageLayout';
import { SkeletonText } from '@/ds/components/Skeleton';
import { TextAndIcon } from '@/ds/components/Text';
import { IconArrowLeft } from '@/ds/icons/central/IconArrowLeft';
import { IconHistory } from '@/ds/icons/central/IconHistory';
import { IconLaw } from '@/ds/icons/central/IconLaw';
import { useLinkComponent } from '@/lib/framework';

export interface DatasetVersionsPageLayoutProps {
  breadcrumbs: ReactNode;
  /** Above the comparison: `DatasetVersionsPageLayout.Header` or its skeleton. */
  header?: ReactNode;
  /** The version pickers: `DatasetCompareVersionToolbar` or its skeleton. */
  toolbar?: ReactNode;
  /** The compared items, their skeleton, or what replaces them (an error, the "pick two versions" note). */
  children: ReactNode;
}

/** The dataset versions page's frame. It only places its slots: the host picks what fills them for each state. */
export function DatasetVersionsPageLayoutRoot({
  breadcrumbs,
  header,
  toolbar,
  children,
}: DatasetVersionsPageLayoutProps) {
  return (
    <PageLayout variant="page" body="fixed" breadcrumbs={breadcrumbs}>
      <h1 className="sr-only">Versions</h1>
      <div className="h-full overflow-hidden px-[3vw] pb-4">
        <div className="grid h-full grid-rows-[auto_1fr] gap-4">
          {header ?? <div />}
          <Columns>
            <Column>
              {toolbar}
              {children}
            </Column>
          </Columns>
        </div>
      </div>
    </PageLayout>
  );
}

export interface DatasetVersionsHeaderProps {
  /** Names the compared dataset. */
  datasetName: string;
  /** How many versions are compared. */
  versionCount: number;
  /** Where "Back to dataset" goes. */
  datasetHref: string;
}

function HeaderFrame({ description, datasetHref }: { description: ReactNode; datasetHref: string }) {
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
    <HeaderFrame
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
export function DatasetVersionsHeaderSkeleton({ datasetHref }: Pick<DatasetVersionsHeaderProps, 'datasetHref'>) {
  return <HeaderFrame datasetHref={datasetHref} description={<SkeletonText className="w-56" />} />;
}

/** The comparison's place until the URL names two versions. */
export function DatasetVersionsPickTwo() {
  return (
    <div className="grid h-full min-w-min content-start items-start overflow-auto">
      <div className="py-5 text-center text-muted-foreground">
        <p>Select at least two versions to compare.</p>
      </div>
    </div>
  );
}
