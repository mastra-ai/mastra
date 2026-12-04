import { useState } from 'react';
import { parseFieldErrors } from '../utils/item-field-errors';
import type { FieldErrors } from '../utils/item-field-errors';
import type { ItemFieldError } from '../utils/item-fields';

/**
 * The draft of a dataset item form, with the error the form or the API gave for one of its fields.
 * Any edit clears both, since the text they were about has changed.
 */
export function useDatasetItemDraft<Draft extends object>(initial: () => Draft) {
  const [draft, setDraft] = useState(initial);
  const [formError, setFormError] = useState<ItemFieldError>();
  const [apiErrors, setApiErrors] = useState<FieldErrors>();

  const update = (patch: (current: Draft) => Partial<Draft>) => {
    setDraft(current => ({ ...current, ...patch(current) }));
    setFormError(undefined);
    setApiErrors(undefined);
  };

  return {
    draft,
    update,
    /** Edits one field, e.g. `onChange={edit('input')}`. */
    edit:
      <Field extends keyof Draft>(field: Field) =>
      (value: Draft[Field]) =>
        update(current => ({ ...current, [field]: value })),
    /** The errors to hand `DatasetItemFields`. */
    errors: { form: formError, api: apiErrors },
    /** Shows why the form refused a field. */
    refuse: setFormError,
    /** Shows the schema errors a rejection carries on their field, and returns them; `undefined` when it carried none. */
    showApiErrors: (error: unknown) => {
      const fieldErrors = parseFieldErrors(error);
      if (fieldErrors) setApiErrors(fieldErrors);
      return fieldErrors;
    },
  };
}
