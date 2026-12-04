import type { ReactNode } from 'react';
import { Button } from '@/ds/components/Button';
import { MainHeader } from '@/ds/components/MainHeader';
import { IconArrowLeft } from '@/ds/icons/central/IconArrowLeft';
import { IconLaw } from '@/ds/icons/central/IconLaw';
import { useLinkComponent } from '@/lib/framework';

export function DatasetVersionsHeaderFrame({
  description,
  datasetHref,
}: {
  description: ReactNode;
  datasetHref: string;
}) {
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
