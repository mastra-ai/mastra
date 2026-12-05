import type { ReactNode } from 'react';
import { Breadcrumb, Crumb } from '@/ds/components/Breadcrumb';
import { DatasetsIcon } from '@/ds/icons/DatasetsIcon';
import { useLinkComponent } from '@/lib/framework';

export interface DatasetBreadcrumbsProps {
  /** Where the "Datasets" crumb links to. */
  datasetsHref: string;
  /** The crumbs after "Datasets": `DatasetBreadcrumbs.Dataset` (or its skeleton), `.Version`, then the page's own. */
  children?: ReactNode;
}

/** "Datasets / <dataset> [/ version] [/ …]". The host fills each crumb with the records it loaded. */
export function DatasetBreadcrumbsRoot({ datasetsHref, children }: DatasetBreadcrumbsProps) {
  const { Link } = useLinkComponent();
  return (
    <Breadcrumb label="Breadcrumb" className="min-w-0 flex-1 overflow-hidden" listClassName="min-w-0">
      <Crumb as={Link} href={datasetsHref} icon={<DatasetsIcon />}>
        Datasets
      </Crumb>
      {children}
    </Breadcrumb>
  );
}
