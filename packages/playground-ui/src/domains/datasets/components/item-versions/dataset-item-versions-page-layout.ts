import { DatasetItemVersionLoading } from './dataset-item-version-loading';
import { DatasetItemVersionNotPicked } from './dataset-item-version-not-picked';
import { DatasetItemVersionNote } from './dataset-item-version-note';
import { DatasetItemVersionSelect } from './dataset-item-version-select';
import { DatasetItemVersionSelectSkeleton } from './dataset-item-version-select-skeleton';
import { DatasetItemVersionsDiffToggle } from './dataset-item-versions-diff-toggle';
import { DatasetItemVersionsPageLayoutRoot } from './dataset-item-versions-page-layout-root';
import { DatasetItemVersionsSide } from './dataset-item-versions-side';

export const DatasetItemVersionsPageLayout = Object.assign(DatasetItemVersionsPageLayoutRoot, {
  Side: DatasetItemVersionsSide,
  VersionSelect: DatasetItemVersionSelect,
  VersionSelectSkeleton: DatasetItemVersionSelectSkeleton,
  Loading: DatasetItemVersionLoading,
  Note: DatasetItemVersionNote,
  NotPicked: DatasetItemVersionNotPicked,
  DiffToggle: DatasetItemVersionsDiffToggle,
});

export { itemVersionAsItem } from './item-version-as-item';
export type { DatasetItemVersionsPageLayoutProps } from './dataset-item-versions-page-layout-root';
export type { DatasetItemVersionsSideProps } from './dataset-item-versions-side';
export type { DatasetItemVersionSelectProps } from './dataset-item-version-select';
