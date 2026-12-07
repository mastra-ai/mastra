import { createContext, useContext } from 'react';
import type { FieldErrors } from '../utils/item-field-errors';
import type { ItemFieldError, ItemJsonField } from '../utils/item-fields';

export interface DatasetItemFieldsErrors {
  /** The field the form refused before sending, with why. */
  form?: ItemFieldError;
  /** The schema errors the API returned for one field. */
  api?: FieldErrors;
}

export const DatasetItemFieldsErrorsContext = createContext<DatasetItemFieldsErrors>({});

/** Why the form, then the API, refused one field of the item. */
export function useDatasetItemFieldErrors(field: ItemJsonField) {
  const errors = useContext(DatasetItemFieldsErrorsContext);
  return {
    formError: errors.form?.field === field ? errors.form.message : undefined,
    apiErrors: errors.api?.field === field ? errors.api.errors : [],
  };
}
