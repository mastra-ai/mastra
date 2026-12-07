import { useState } from 'react';
import { usePromptBlockEditContext } from './prompt-block-edit-context';
import { PromptBlockEditVariablesSection } from './prompt-block-edit-variables-section';
import { PromptBlockVariableList } from './prompt-block-variable-list';
import { JSONSchemaForm, jsonSchemaToFields } from '@/ds/components/JSONSchemaForm';
import type { JsonSchema } from '@/utils/json-schema';

/** Edits the variables a prompt block's `{{name}}` placeholders read, as a JSON schema. */
export function PromptBlockEditVariables() {
  const { form } = usePromptBlockEditContext();
  // The editor keeps its own fields once mounted; the form only seeds them.
  const [fields] = useState(() => jsonSchemaToFields(form.getValues('variables')));

  return (
    <PromptBlockEditVariablesSection>
      <JSONSchemaForm.Root
        onChange={(schema: JsonSchema) => form.setValue('variables', schema, { shouldDirty: true })}
        defaultValue={fields}
        maxDepth={5}
      >
        <div className="flex flex-col gap-3">
          <PromptBlockVariableList />
          <JSONSchemaForm.AddField className="self-start">Add variable</JSONSchemaForm.AddField>
        </div>
      </JSONSchemaForm.Root>
    </PromptBlockEditVariablesSection>
  );
}
