'use client';

import { Crumb } from '@/ds/components/Breadcrumb';
import { ExperimentsIcon } from '@/ds/icons/ExperimentsIcon';
import { useLinkComponent } from '@/lib/framework';

export function ExperimentsCrumb({ experimentsHref }: { experimentsHref: string }) {
  const { Link } = useLinkComponent();
  return (
    <Crumb as={Link} href={experimentsHref} icon={<ExperimentsIcon />}>
      Experiments
    </Crumb>
  );
}
