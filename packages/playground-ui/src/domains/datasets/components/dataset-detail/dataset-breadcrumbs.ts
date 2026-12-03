import { DatasetBreadcrumbsDataset } from './dataset-breadcrumbs-dataset';
import { DatasetBreadcrumbsRoot } from './dataset-breadcrumbs-root';
import { DatasetBreadcrumbsVersion } from './dataset-breadcrumbs-version';

export const DatasetBreadcrumbs = Object.assign(DatasetBreadcrumbsRoot, {
  Dataset: DatasetBreadcrumbsDataset,
  Version: DatasetBreadcrumbsVersion,
});
export type { DatasetBreadcrumbsProps } from './dataset-breadcrumbs-root';
export type { DatasetBreadcrumbsDatasetProps } from './dataset-breadcrumbs-dataset';
export type { DatasetBreadcrumbsVersionProps } from './dataset-breadcrumbs-version';
