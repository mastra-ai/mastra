import {
  DatasetBreadcrumbsDataset,
  DatasetBreadcrumbsDatasetSkeleton,
  DatasetBreadcrumbsRoot,
  DatasetBreadcrumbsVersion,
} from './dataset-breadcrumbs-parts';

export const DatasetBreadcrumbs = Object.assign(DatasetBreadcrumbsRoot, {
  Dataset: DatasetBreadcrumbsDataset,
  DatasetSkeleton: DatasetBreadcrumbsDatasetSkeleton,
  Version: DatasetBreadcrumbsVersion,
});
export type {
  DatasetBreadcrumbsProps,
  DatasetBreadcrumbsDatasetProps,
  DatasetBreadcrumbsVersionProps,
} from './dataset-breadcrumbs-parts';
