import {
  EditDatasetPageFormSkeleton,
  EditDatasetPageLayoutRoot,
  EditDatasetPageNameSkeleton,
} from './edit-dataset-page-layout-parts';

export const EditDatasetPageLayout = Object.assign(EditDatasetPageLayoutRoot, {
  NameSkeleton: EditDatasetPageNameSkeleton,
  FormSkeleton: EditDatasetPageFormSkeleton,
});
export type { EditDatasetPageLayoutProps } from './edit-dataset-page-layout-parts';
