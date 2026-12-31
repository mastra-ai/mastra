import type { ReactNode } from 'react';
import { Button } from '@/ds/components/Button';
import { PageHeader } from '@/ds/components/PageHeader';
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
    <PageHeader className="mt-6 mb-4">
      <PageHeader.Title>
        <IconLaw /> Compare Dataset Versions
      </PageHeader.Title>
      <PageHeader.Description>{description}</PageHeader.Description>
      <PageHeader.Action>
        <Button render={<Link href={datasetHref} />} icon={<IconArrowLeft />}>
          Back to dataset
        </Button>
      </PageHeader.Action>
    </PageHeader>
  );
}
