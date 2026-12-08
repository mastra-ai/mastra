import type { CreateStoredPromptBlockParams, StoredPromptBlockResponse } from '@mastra/client-js';
import type { PromptBlockFormValues } from './utils/form-validation';
import { fieldsToJSONSchema, jsonSchemaToFields } from '@/ds/components/JSONSchemaForm';

/** What the form edits of a prompt block, or of one of its versions. */
export type PromptBlockEditSource = Pick<
  StoredPromptBlockResponse,
  'name' | 'description' | 'content' | 'rules' | 'requestContextSchema'
>;

/**
 * The form's values for a block or a version. The variables come as the variables editor writes them, so opening a
 * block leaves the form unchanged.
 */
export function promptBlockFormValues(source: PromptBlockEditSource): PromptBlockFormValues {
  return {
    name: source.name,
    description: source.description ?? '',
    content: source.content,
    rules: source.rules,
    variables: fieldsToJSONSchema(jsonSchemaToFields(source.requestContextSchema)),
  };
}

/** The block the form describes, as the server takes it to create or to save one. */
export function promptBlockParams(values: PromptBlockFormValues): CreateStoredPromptBlockParams {
  return {
    name: values.name,
    description: values.description || undefined,
    content: values.content,
    rules: values.rules,
    requestContextSchema: values.variables && { ...values.variables },
  };
}
