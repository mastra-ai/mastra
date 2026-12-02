import type { ReactNode } from 'react';
import { Breadcrumb, Crumb, CrumbSkeleton } from '@/ds/components/Breadcrumb';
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

export interface DatasetBreadcrumbsDatasetProps {
  name: string;
  /** Switches to another dataset, e.g. a `DatasetCombobox` spread with `crumbSwitcherTriggerProps`. */
  switcher?: ReactNode;
  /** Whether this crumb is the page itself (nothing comes after it). */
  isCurrent?: boolean;
}

/** The dataset's crumb. */
export function DatasetBreadcrumbsDataset({ name, switcher, isCurrent }: DatasetBreadcrumbsDatasetProps) {
  return (
    <Crumb as="span" isCurrent={isCurrent} switcher={switcher}>
      {name}
    </Crumb>
  );
}

/** The dataset's crumb while the host loads the dataset. */
export function DatasetBreadcrumbsDatasetSkeleton() {
  return <CrumbSkeleton />;
}

export interface DatasetBreadcrumbsVersionProps {
  /** e.g. `Latest (v3)` or `v2`. */
  label: string;
  /** Switches to another version, e.g. a `DatasetVersions` spread with `crumbSwitcherTriggerProps`. */
  switcher?: ReactNode;
}

/** The version's crumb, the page itself. */
export function DatasetBreadcrumbsVersion({ label, switcher }: DatasetBreadcrumbsVersionProps) {
  return (
    <Crumb as="span" isCurrent switcher={switcher}>
      {label}
    </Crumb>
  );
}
