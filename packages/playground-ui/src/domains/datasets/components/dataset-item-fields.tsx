import type { ItemJsonField } from '../utils/item-fields';
import { DatasetFieldErrors } from './dataset-field-errors';
import { DatasetItemFieldsErrorsContext, useDatasetItemFieldErrors } from './dataset-item-fields-errors';
import type { DatasetItemFieldsErrors } from './dataset-item-fields-errors';
import { CodeEditor } from '@/ds/components/CodeEditor';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/ds/components/Field';
import { cn } from '@/utils/cn';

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

/** Copying an editor that holds nothing worth copying is noise. */
const hasContent = (text: string) => !['', '{}'].includes(text.trim());

const isJson = (text: string) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

export interface DatasetItemJsonFieldProps {
  value: string;
  onChange: (value: string) => void;
  /** Overrides the field's label; `null` hides it. */
  label?: string | null;
  /** The editor's accessible name when it differs from the label, e.g. with the label hidden. */
  editorLabel?: string;
  description?: string;
  placeholder?: string;
  /** The editor's height, e.g. `min-h-30` or `h-80`. */
  className?: string;
}

interface JsonFieldProps extends DatasetItemJsonFieldProps {
  field: ItemJsonField;
  defaultLabel: string;
  required?: boolean;
}

/** A JSON editor for one field of the item, with why the form or the API refused it. */
function JsonField({
  field,
  defaultLabel,
  required,
  value,
  onChange,
  label,
  editorLabel,
  description,
  placeholder,
  className,
}: JsonFieldProps) {
  const { formError, apiErrors } = useDatasetItemFieldErrors(field);
  const shownLabel = label === undefined ? defaultLabel : label;

  return (
    <Field invalid={Boolean(formError) || apiErrors.length > 0}>
      {shownLabel && <FieldLabel required={required}>{shownLabel}</FieldLabel>}
      {description && <FieldDescription>{description}</FieldDescription>}
      <CodeEditor
        value={value}
        onChange={onChange}
        aria-label={editorLabel ?? shownLabel ?? defaultLabel}
        placeholder={placeholder}
        showCopyButton={hasContent(value)}
        showFormatButton={hasContent(value) && isJson(value)}
        className={cn('min-h-20', className)}
      />
      <FieldError>{formError}</FieldError>
      <DatasetFieldErrors field={field} errors={apiErrors} />
    </Field>
  );
}

/** What the target receives when the item runs. */
export const DatasetItemInputField = (props: DatasetItemJsonFieldProps) => (
  <JsonField field="input" defaultLabel="Input (JSON)" required {...props} />
);

/** The expected answer scorers compare against. */
export const DatasetItemGroundTruthField = (props: DatasetItemJsonFieldProps) => (
  <JsonField field="groundTruth" defaultLabel="Ground Truth (JSON, optional)" {...props} />
);

/** The steps the target should take, as JSON. */
export const DatasetItemTrajectoryField = (props: DatasetItemJsonFieldProps) => (
  <JsonField field="expectedTrajectory" defaultLabel="Expected Trajectory (JSON, optional)" {...props} />
);

/** Mocks served in place of running the tools. */
export const DatasetItemToolMocksField = (props: DatasetItemJsonFieldProps) => (
  <JsonField field="toolMocks" defaultLabel="Tool Mocks (JSON array, optional)" {...props} />
);

/** Values passed to the target when the item runs. */
export const DatasetItemRequestContextField = (props: DatasetItemJsonFieldProps) => (
  <JsonField field="requestContext" defaultLabel="Request Context (JSON, optional)" {...props} />
);

/** Free-form data kept with the item. */
export const DatasetItemMetadataField = (props: DatasetItemJsonFieldProps) => (
  <JsonField field="metadata" defaultLabel="Metadata (JSON, optional)" {...props} />
);
