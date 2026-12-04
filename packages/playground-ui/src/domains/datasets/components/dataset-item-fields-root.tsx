import type { DatasetItemFieldsErrors } from './dataset-item-fields-errors';
import { DatasetItemFieldsErrorsContext } from './dataset-item-fields-errors';

/** The item fields of a form, sharing the errors each field shows. */
export function DatasetItemFieldsRoot({
  errors,
  children,
}: {
  errors: DatasetItemFieldsErrors;
  children: React.ReactNode;
}) {
  return <DatasetItemFieldsErrorsContext.Provider value={errors}>{children}</DatasetItemFieldsErrorsContext.Provider>;
}
