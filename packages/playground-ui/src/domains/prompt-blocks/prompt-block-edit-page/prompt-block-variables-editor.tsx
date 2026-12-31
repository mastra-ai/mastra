import { useState } from 'react';
import { PromptBlockVariableList } from './prompt-block-variable-list';
import { JSONSchemaForm, jsonSchemaToFields } from '@/ds/components/JSONSchemaForm';
import type { JsonSchema } from '@/utils/json-schema';

export interface PromptBlockVariablesEditorProps {
  /** The variables the editor starts from. */
  value?: JsonSchema;
  /** Called with the variables as a JSON schema each time the person changes them. */
  onChange: (schema: JsonSchema) => void;
}

/** One row per variable, and a button to add one. Key it to start it afresh from another `value`. */
export function PromptBlockVariablesEditor({ value, onChange }: PromptBlockVariablesEditorProps) {
  // The editor owns its rows once mounted: `value` only seeds them.
  const [fields] = useState(() => jsonSchemaToFields(value));

  return (
    <JSONSchemaForm.Root onChange={onChange} defaultValue={fields} maxDepth={5}>
      <div className="flex flex-col gap-3">
        <PromptBlockVariableList />
        <JSONSchemaForm.AddField className="self-start">Add variable</JSONSchemaForm.AddField>
      </div>
    </JSONSchemaForm.Root>
  );
}
