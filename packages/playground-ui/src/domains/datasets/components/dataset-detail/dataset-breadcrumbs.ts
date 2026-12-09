import { DatasetBreadcrumbsDataset } from './dataset-breadcrumbs-dataset';
import { DatasetBreadcrumbsDatasetSkeleton } from './dataset-breadcrumbs-dataset-skeleton';
import { DatasetBreadcrumbsRoot } from './dataset-breadcrumbs-root';
import { DatasetBreadcrumbsVersion } from './dataset-breadcrumbs-version';

export const DatasetBreadcrumbs = Object.assign(DatasetBreadcrumbsRoot, {
  Dataset: DatasetBreadcrumbsDataset,
  DatasetSkeleton: DatasetBreadcrumbsDatasetSkeleton,
  Version: DatasetBreadcrumbsVersion,
});
export type { DatasetBreadcrumbsProps } from './dataset-breadcrumbs-root';
export type { DatasetBreadcrumbsDatasetProps } from './dataset-breadcrumbs-dataset';
export type { DatasetBreadcrumbsVersionProps } from './dataset-breadcrumbs-version';
