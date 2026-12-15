import { useController, useFormState } from 'react-hook-form';
import { usePromptBlockEditContext } from './prompt-block-edit-context';
import { PromptBlockEditVariablesSection } from './prompt-block-edit-variables-section';
import { PromptBlockVariablesEditor } from './prompt-block-variables-editor';

/** Edits the variables a prompt block's `{{name}}` placeholders read, as a JSON schema. */
export function PromptBlockEditVariables() {
  const { form } = usePromptBlockEditContext();
  // A field of its own, so a refetch keeps the person's variables or replaces them whole, never key by key.
  const { field } = useController({ control: form.control, name: 'variables' });
  const { defaultValues } = useFormState({ control: form.control });

  return (
    <PromptBlockEditVariablesSection>
      {/* The form takes new variables when the host refetches the block or the person publishes it: the editor
          starts afresh from them, so it always shows what a save sends. */}
      <PromptBlockVariablesEditor
        key={JSON.stringify(defaultValues?.variables)}
        value={field.value}
        onChange={field.onChange}
      />
    </PromptBlockEditVariablesSection>
  );
}
