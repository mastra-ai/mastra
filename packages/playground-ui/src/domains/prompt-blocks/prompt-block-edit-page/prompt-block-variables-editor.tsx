import { useWatch } from 'react-hook-form';
import type { UseFormReturn } from 'react-hook-form';
import { PromptBlockVariableField } from './prompt-block-variable-field';
import type { PromptBlockFormValues } from './utils/form-validation';
import { JSONSchemaForm, jsonSchemaToFields } from '@/ds/components/JSONSchemaForm';
import type { JsonSchema } from '@/utils/json-schema';

export interface PromptBlockVariablesEditorProps {
  form: UseFormReturn<PromptBlockFormValues>;
  /** Changes when the form is reset with new data, so the editor starts over from it. */
  resetKey?: number | string;
}

/** Edits the variables a prompt block's `{{name}}` placeholders read, as a JSON schema on the form. */
export function PromptBlockVariablesEditor({ form, resetKey = 0 }: PromptBlockVariablesEditorProps) {
  const variables = useWatch({ control: form.control, name: 'variables' });

  return (
    <JSONSchemaForm.Root
      key={resetKey}
      onChange={(schema: JsonSchema) => form.setValue('variables', schema, { shouldDirty: true })}
      defaultValue={jsonSchemaToFields(variables)}
      maxDepth={5}
    >
      <JSONSchemaForm.FieldList>
        {(field, _index, { parentPath, depth }) => (
          <PromptBlockVariableField key={field.id} field={field} parentPath={parentPath} depth={depth} />
        )}
      </JSONSchemaForm.FieldList>
      <div className="p-2">
        <JSONSchemaForm.AddField>Add variable</JSONSchemaForm.AddField>
      </div>
    </JSONSchemaForm.Root>
  );
}
