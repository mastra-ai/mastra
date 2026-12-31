import type { ReactNode } from 'react';
import { Crumb } from '@/ds/components/Breadcrumb';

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
