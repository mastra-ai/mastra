import { EditDatasetPageFormSkeleton } from './edit-dataset-page-form-skeleton';
import { EditDatasetPageLayoutRoot } from './edit-dataset-page-layout-root';
import { EditDatasetPageNameSkeleton } from './edit-dataset-page-name-skeleton';

export const EditDatasetPageLayout = Object.assign(EditDatasetPageLayoutRoot, {
  NameSkeleton: EditDatasetPageNameSkeleton,
  FormSkeleton: EditDatasetPageFormSkeleton,
});
export type { EditDatasetPageLayoutProps } from './edit-dataset-page-layout-root';
