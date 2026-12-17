import type { ItemJsonField } from '../utils/item-fields';
import { DatasetFieldErrors } from './dataset-field-errors';
import type { DatasetItemJsonFieldProps } from './dataset-item-fields';
import { useDatasetItemFieldErrors } from './dataset-item-fields-errors';
import { CodeEditor } from '@/ds/components/CodeEditor';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/ds/components/Field';
import { cn } from '@/utils/cn';

export interface JsonItemFieldProps extends DatasetItemJsonFieldProps {
  field: ItemJsonField;
  defaultLabel: string;
  required?: boolean;
}

/** A JSON editor for one field of the item, with why the form or the API refused it. */
export function JsonItemField({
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
}: JsonItemFieldProps) {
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
