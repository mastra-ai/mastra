import type { ReactNode } from 'react';
import { Crumb } from '@/ds/components/Breadcrumb';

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
