import { useFormState } from 'react-hook-form';
import { usePromptBlockEditContext } from './prompt-block-edit-context';
import { PromptBlockEditSection } from './prompt-block-edit-section';
import { Field, FieldError, FieldLabel } from '@/ds/components/Field';
import { Input } from '@/ds/components/Input';
import { Textarea } from '@/ds/components/Textarea';

export const DETAILS_TITLE = 'Configuration';
export const DETAILS_SUBTITLE = "Define your prompt block's name and description.";

/** The block's name and description. */
export function PromptBlockEditDetails() {
  const { form } = usePromptBlockEditContext();
  const { errors } = useFormState({ control: form.control, name: ['name', 'description'] });

  return (
    <PromptBlockEditSection title={DETAILS_TITLE} subtitle={DETAILS_SUBTITLE}>
      <Field invalid={Boolean(errors.name)}>
        <FieldLabel required>Name</FieldLabel>
        <Input placeholder="My Prompt Block" required {...form.register('name')} />
        <FieldError>{errors.name?.message}</FieldError>
      </Field>

      <Field invalid={Boolean(errors.description)}>
        <FieldLabel>Description</FieldLabel>
        <Textarea placeholder="Describe what this prompt block does" {...form.register('description')} />
        <FieldError>{errors.description?.message}</FieldError>
      </Field>
    </PromptBlockEditSection>
  );
}
