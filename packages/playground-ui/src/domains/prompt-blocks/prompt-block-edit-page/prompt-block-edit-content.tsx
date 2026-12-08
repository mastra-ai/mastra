import { Controller, useController, useWatch } from 'react-hook-form';
import { SectionHeader } from '../section-header';
import { usePromptBlockEditContext } from './prompt-block-edit-context';
import { DisplayConditionsDialog } from '@/domains/instruction-blocks/display-conditions-dialog';
import { CodeEditor } from '@/ds/components/CodeEditor';
import { Form } from '@/ds/components/Form';

/** The block's text, with the display conditions that decide when it is used. */
export function PromptBlockEditContent() {
  const { form } = usePromptBlockEditContext();
  const { control } = form;
  const schema = useWatch({ control, name: 'variables' });
  // A field of its own, so a refetch keeps the person's conditions or replaces them whole, never rule by rule.
  const { field: rules } = useController({ control, name: 'rules' });

  return (
    <Form className="h-full">
      <div className="flex h-full flex-col gap-3 px-4">
        <div className="flex items-center justify-between">
          <SectionHeader
            title="Content"
            subtitle="Write the prompt block content. Use {{variableName}} for template variables."
          />
          <DisplayConditionsDialog
            entityName="Prompt Block"
            schema={schema}
            rules={rules.value}
            onRulesChange={rules.onChange}
          />
        </div>
        <Controller
          name="content"
          control={control}
          render={({ field }) => (
            <div className="flex flex-1 flex-col">
              <CodeEditor
                value={field.value ?? ''}
                onChange={field.onChange}
                language="markdown"
                showCopyButton
                placeholder="Enter prompt block content"
                highlightVariables
                schema={schema}
                className="min-h-[200px] flex-1"
              />
            </div>
          )}
        />
      </div>
    </Form>
  );
}
